// The bookkeeping of a session's tabs, apart from the pages in them: their order, the tab the
// pane shows, the tab the agent works in, which page opened which, and which pages are released
// to stay within the live limit.

/** 跨所有会话同时常驻的内置浏览器页面上限；超出时优先释放最久未展示的空闲页面。 */
export const MAX_LIVE_TABS = 4

/** 后台隐藏页面空闲超过该时长（毫秒）后自动释放 WebContents 以回收内存；切回时自动重载。 */
export const IDLE_TAB_RELEASE_MS = 10 * 60_000

export interface StripTab {
  id: string
  /** The tab whose page opened this one with `window.open`, while that tab is open. */
  opener: string | null
  /** Who opened it: the agent's calls, or the user. */
  by: 'agent' | 'user'
}

export interface AddTab {
  /** Puts the tab right after this one; at the end by default. */
  after?: string | null
  opener?: string | null
  /** The pane shows it. */
  select: boolean
  /** It becomes the agent's current tab, which the agent opened. */
  agent: boolean
}

/**
 * One session's strip. The user selects what the pane shows; the agent has its own current tab,
 * which the user's selecting never changes. A popup sits right after its opener, and when it
 * closes the opener takes its place for the pane and for the agent.
 */
export class TabStrip {
  private list: StripTab[] = []
  private chosen: string | null = null
  private agentTab: string | null = null
  // Tabs the user opened and allowed the agent, which may use them from then on.
  private readonly allowed = new Set<string>()
  // Tabs in windows of their own, which the pane never shows.
  private readonly away = new Set<string>()

  get tabs(): readonly StripTab[] {
    return this.list
  }

  get selected(): string | null {
    return this.chosen
  }

  /** The tab the user has in view: the pane's, else the last one in a window of its own. */
  get inView(): string | null {
    return this.chosen ?? this.list.findLast((tab) => this.away.has(tab.id))?.id ?? null
  }

  /** The tab the agent's own calls opened or used last; null until it uses one. */
  get agent(): string | null {
    return this.agentTab
  }

  get size(): number {
    return this.list.length
  }

  has(id: string): boolean {
    return this.list.some((tab) => tab.id === id)
  }

  indexOf(id: string): number {
    return this.list.findIndex((tab) => tab.id === id)
  }

  at(index: number): StripTab | null {
    return Number.isInteger(index) ? (this.list[index] ?? null) : null
  }

  opener(id: string): string | null {
    return this.list.find((tab) => tab.id === id)?.opener ?? null
  }

  add(id: string, how: AddTab): void {
    if (this.has(id)) throw new Error(`Tab ${id} is already open`)
    const opener = how.opener && this.has(how.opener) ? how.opener : null
    const after = how.after ? this.indexOf(how.after) : -1
    const tab: StripTab = { id, opener, by: how.agent ? 'agent' : 'user' }
    if (after === -1) this.list.push(tab)
    else this.list.splice(after + 1, 0, tab)
    if (how.select || this.chosen === null) this.chosen = id
    if (how.agent) this.agentTab = id
  }

  select(id: string): boolean {
    if (!this.has(id) || this.away.has(id) || this.chosen === id) return false
    this.chosen = id
    return true
  }

  isAway(id: string): boolean {
    return this.away.has(id)
  }

  /**
   * Marks a tab as one in a window of its own, or as back in the pane. The pane goes on with its
   * neighbour; one that showed none takes a tab that comes back.
   */
  setAway(id: string, away: boolean): boolean {
    if (!this.has(id) || this.away.has(id) === away) return false
    if (away) {
      this.away.add(id)
      if (this.chosen === id) this.chosen = this.nextTo(this.indexOf(id))
    } else {
      this.away.delete(id)
      this.chosen ??= id
    }
    return true
  }

  /** The tab the pane shows once the one at `index` is not there: the left one, else the right. */
  private nextTo(index: number): string | null {
    const here = (tab: StripTab): boolean => !this.away.has(tab.id)
    return (
      this.list.slice(0, index).findLast(here)?.id ??
      this.list.slice(index + 1).find(here)?.id ??
      null
    )
  }

  /** Whether the agent may act on a tab: one it opened, or one the user allowed it. */
  usable(id: string): boolean {
    const tab = this.list.find((entry) => entry.id === id)
    return !!tab && (tab.by === 'agent' || this.allowed.has(id))
  }

  /** Allows the agent a tab the user opened, or takes the allow back. */
  allow(id: string, allowed: boolean): boolean {
    if (!this.has(id) || this.allowed.has(id) === allowed) return false
    if (allowed) this.allowed.add(id)
    else this.allowed.delete(id)
    return true
  }

  byOf(id: string): 'agent' | 'user' | null {
    return this.list.find((tab) => tab.id === id)?.by ?? null
  }

  isAllowed(id: string): boolean {
    return this.allowed.has(id)
  }

  setAgent(id: string | null): void {
    if (id === null || this.has(id)) this.agentTab = id
  }

  /**
   * The tab the agent's calls act on: its own, else the one the user has in view, which it then
   * keeps as its own so the user's next selection does not move it.
   */
  agentTarget(): string | null {
    this.agentTab ??= this.inView
    return this.agentTab
  }

  /**
   * Closes a tab. The pane then shows the tab's opener when it is still open, else its neighbour
   * on the left, else on the right; the agent goes back to the opener, or has no tab.
   */
  remove(id: string): void {
    const index = this.indexOf(id)
    if (index === -1) return
    const { opener } = this.list[index]
    const next = this.nextTo(index)
    this.list.splice(index, 1)
    this.allowed.delete(id)
    this.away.delete(id)
    for (const tab of this.list) if (tab.opener === id) tab.opener = null
    if (this.agentTab === id) this.agentTab = opener
    if (this.chosen !== id) return
    this.chosen = opener !== null && !this.away.has(opener) ? opener : next
  }

  clear(): void {
    this.list = []
    this.allowed.clear()
    this.away.clear()
    this.chosen = null
    this.agentTab = null
  }
}

export interface LiveTab {
  id: string
  /** It has a page now. */
  live: boolean
  /** When the pane last showed it, in ms since the epoch. */
  lastShown: number
  /** On screen, the agent's in a turn that uses it, or the one being made: never released. */
  keep: boolean
  /** When its load last showed a sign of life, in ms since the epoch; null when none runs. */
  loadAliveAt: number | null
}

/**
 * The tabs to release so that one more page fits under `max`: the least recently shown live ones
 * that nothing keeps, a load included, oldest first. Fewer when the kept ones alone fill the limit.
 */
export function tabsToRelease(tabs: Iterable<LiveTab>, max = MAX_LIVE_TABS): string[] {
  const live = [...tabs].filter((tab) => tab.live)
  const over = live.length - (max - 1)
  if (over <= 0) return []
  return live
    .filter((tab) => !tab.keep && tab.loadAliveAt === null)
    .sort((a, b) => a.lastShown - b.lastShown)
    .slice(0, over)
    .map((tab) => tab.id)
}

/**
 * 计算当前已超时应释放的后台隐藏页面，以及下一个空闲页面到期前的等待时间（毫秒）。
 * 若不存在可释放的后台存活页面，或 `idleMs <= 0`，则 `nextCheckIn` 为 `null`（无需挂定时器）。
 */
export function idleTabsToRelease(
  tabs: Iterable<LiveTab>,
  now: number,
  idleMs = IDLE_TAB_RELEASE_MS,
): { release: string[]; nextCheckIn: number | null } {
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    return { release: [], nextCheckIn: null }
  }
  const release: string[] = []
  let nextCheckIn: number | null = null
  for (const tab of tabs) {
    if (!tab.live || tab.keep) continue
    // A page that hangs while it loads never ends its load, so a load keeps its tab only as long as
    // it gets on.
    const elapsed = Math.max(0, now - Math.max(tab.lastShown, tab.loadAliveAt ?? 0))
    if (elapsed >= idleMs) {
      release.push(tab.id)
    } else {
      const remaining = idleMs - elapsed
      if (nextCheckIn === null || remaining < nextCheckIn) {
        nextCheckIn = remaining
      }
    }
  }
  return { release, nextCheckIn }
}

/** A tab as `browser_tabs` answers it. */
export interface ListedTab {
  index: number
  url: string
  title: string
  /** The agent's current tab, which its other tools act on. */
  current: boolean
  /** Released to save memory: selecting it loads it again. */
  released: boolean
  /** The agent opened it; one the user opened needs their allow. */
  yours: boolean
  /** The agent may act on it now. */
  usable: boolean
}

export function listTabs(
  tabs: readonly {
    id: string
    url: string | null
    title: string | null
    released: boolean
    by?: 'agent' | 'user'
    usable?: boolean
  }[],
  current: string | null,
): ListedTab[] {
  return tabs.map((tab, index) => ({
    index,
    url: tab.url ?? 'about:blank',
    title: tab.title ?? '',
    current: tab.id === current,
    released: tab.released,
    yours: tab.by !== 'user',
    usable: tab.usable ?? true,
  }))
}

/** The tabs as lines an agent reads, one per tab, the current one marked. */
export function tabsText(tabs: readonly ListedTab[]): string {
  if (tabs.length === 0) return 'The browser has no tabs. Open one with browser_navigate.'
  return tabs
    .map((tab) => {
      const marks = [
        tab.current ? '(current)' : '',
        tab.released ? '(released)' : '',
        tab.yours ? '' : tab.usable ? '(the user opened it)' : '(the user opened it; ask first)',
      ]
        .filter(Boolean)
        .join(' ')
      const title = tab.title ? ` "${tab.title}"` : ''
      return `- ${tab.index}:${marks ? ` ${marks}` : ''}${title} ${tab.url}`
    })
    .join('\n')
}

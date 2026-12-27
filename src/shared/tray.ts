// The contract between main and the menu bar panel, the page the tray icon's left click opens.

import type {
  AgentAccount,
  AgentsApi,
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  PlanLimit,
} from './agent-host'
import type { IpcEventChannel, KettuApi } from './ipc'
import { PLACED_EVENTS, PLACED_METHODS } from './plugin-placed'
import { PLUGIN_ITEM_LIMITS } from './plugin-slot-content'
import { isPluginSlotKey, type PluginSlotKey } from './plugin-slot-key'
import type { AgentId, HarnessId } from './thread'
import type { TrayWidgetItem } from './tray-widgets'

export * from './tray-widgets'

/** The sidebar's pages the panel opens, in no order of their own: the sidebar's order wins. */
export const TRAY_PAGES = ['usage', 'routines', 'artifacts', 'marketplace'] as const

export type TrayPage = (typeof TRAY_PAGES)[number]

/** The switches and quick settings on the panel's tiles, each with the Settings row it opens. */
export const TRAY_SWITCHES = ['remote', 'island', 'sound', 'prevent-sleep', 'theme'] as const

export type TraySwitch = (typeof TRAY_SWITCHES)[number]

/** What a switch tile's click does: turn it on or off, retry after failure, or cycle modes. */
export type TraySwitchAction = 'on' | 'off' | 'retry' | 'cycle'

/** Where the panel sends the user: a place in the main window, which comes forward for it. */
export type TrayTarget =
  | { kind: 'app' }
  | { kind: 'new-session' }
  | { kind: 'settings' }
  /** The Settings row of a switch's tile. */
  | { kind: 'setting'; row: TraySwitch }
  | { kind: 'page'; page: TrayPage }
  /** What a plugin's tile leads to, by its entry and the id its script gave the line. */
  | { kind: 'plugin'; entry: PluginSlotKey; item?: string }

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  (list as readonly unknown[]).includes(value)

export function isTrayTarget(value: unknown): value is TrayTarget {
  if (typeof value !== 'object' || value === null) return false
  const { kind, row, page, entry, item } = value as Record<string, unknown>
  if (kind === 'setting') return isOneOf(TRAY_SWITCHES, row)
  if (kind === 'page') return isOneOf(TRAY_PAGES, page)
  if (kind === 'plugin') {
    const named =
      item === undefined || (typeof item === 'string' && item.length <= PLUGIN_ITEM_LIMITS.id)
    return isPluginSlotKey(entry) && named
  }
  return kind === 'app' || kind === 'new-session' || kind === 'settings'
}

export function isTraySwitch(value: unknown): value is TraySwitch {
  return isOneOf(TRAY_SWITCHES, value)
}

export function isTraySwitchAction(value: unknown): value is TraySwitchAction {
  return value === 'on' || value === 'off' || value === 'retry' || value === 'cycle'
}

/** The parts of the panel a theme can draw. */
export const TRAY_THEME_PARTS = ['tray.widget', 'usage.limits'] as const

export type TrayThemePart = (typeof TRAY_THEME_PARTS)[number]

export const isTrayThemePart = (id: string): id is TrayThemePart => isOneOf(TRAY_THEME_PARTS, id)

/** The panel's height in CSS pixels, which main keeps within these bounds. */
export const TRAY_PANEL_HEIGHT = { min: 120, max: 820 }

/** An account's limits are read again from a panel opening only once they are this old. */
export const TRAY_LIMITS_STALE_MS = 5 * 60_000

/** How many accounts one opening may ask to read, and how long an account's key may be. */
export const TRAY_LIMIT_KEYS = { max: 64, chars: 1024 }

/**
 * The agent host's methods the panel may call: its agents with their plan limits, a read of an
 * account's limits, the routines whose mark the Routines page carries, and what plugins' tiles
 * show. The panel's preload refuses every other method.
 */
export const TRAY_HOST_METHODS = [
  'agents.list',
  'agents.refreshLimits',
  'routines.list',
  'usage.summary',
  'usage.status',
  ...PLACED_METHODS,
] as const satisfies readonly HostMethod[]

export type TrayHostMethod = (typeof TRAY_HOST_METHODS)[number]

/**
 * The agent host's events the panel's port takes, and nothing of sessions or requests: the host
 * sends it no other.
 */
export const TRAY_HOST_EVENTS = [
  'agent.status',
  'agent.removed',
  'routine.changed',
  'routine.removed',
  'routine.run',
  'usage.status',
  ...PLACED_EVENTS,
] as const satisfies readonly HostEvent['type'][]

/** The broadcasts the panel's page takes while it shows; none while it is hidden. */
export const TRAY_BROADCASTS = [
  'settings:changed',
  'themes:changed',
  'remote:changed',
  'island:changed',
] as const satisfies readonly IpcEventChannel[]

/**
 * What the menu bar panel reads of an agent on another host: only enough to match an account
 * and pick its newest plan limit reading.
 */
export interface TrayHostAgent {
  id: AgentId
  harnessId: HarnessId
  account: AgentAccount | null
  limits: PlanLimit[]
  officialDisabled?: boolean
}

/** One connected host's agents, as main passes them to the menu bar panel. */
export interface TrayHostAgents {
  hostId: string
  agents: TrayHostAgent[]
}

/** One-way messages the menu bar panel sends to main, taken from its own page alone. */
export interface TraySends {
  'tray:open': [target: TrayTarget]
  'tray:restart': []
  'tray:quit': []
  'tray:hide': []
  'tray:resize': [height: number]
}

/** What the panel's preload exposes as `window.kettu`: the reads it shares and its own calls. */
export interface TrayPanelApi {
  platform: KettuApi['platform']
  client: 'desktop'
  systemLocale: KettuApi['systemLocale']
  settings: Pick<KettuApi['settings'], 'get' | 'onChanged'>
  themes: Pick<KettuApi['themes'], 'get' | 'onChanged'> & {
    /** The templates of the panel's parts (`TRAY_THEME_PARTS`) in a theme in use, and no others. */
    readComponents: KettuApi['themes']['readComponents']
  }
  remote: Pick<KettuApi['remote'], 'status' | 'onChanged'>
  island: Pick<KettuApi['island'], 'status' | 'onChanged'>
  agents: Pick<AgentsApi, 'onEvent' | 'onConnection' | 'onSilent'> & {
    request<M extends TrayHostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>>
    /** Starts the agent host again after it stopped, as the window's banner does. */
    restart(): Promise<void>
  }
  tray: {
    open(target: TrayTarget): void
    restart(): void
    quit(): void
    hide(): void
    /** The page's height, which the window takes. */
    resize(height: number): void
    /** A switch tile's action; the result arrives in the switch's own status or settings. */
    toggle(which: TraySwitch, action: TraySwitchAction): Promise<void>
    /** Saves the panel's customized widget order and sizes to settings. */
    saveWidgets(widgets: TrayWidgetItem[]): Promise<void>
    /**
     * Of the accounts whose limits are old, the keys this opening may read: each at most once
     * every `TRAY_LIMITS_STALE_MS` across openings, which main counts.
     */
    limitsDue(keys: string[]): Promise<string[]>
    /** The panel came forward: the page draws what it had, then reads what changed. */
    onShown(listener: () => void): () => void
    /** The panel hid: the page stops following anything until it shows again. */
    onHidden(listener: () => void): () => void
    /** Other connected hosts' agents, for picking each account's newest plan limit reading. */
    hostAgents(): Promise<TrayHostAgents[]>
    onHostAgentsChanged(listener: (hosts: TrayHostAgents[]) => void): () => void
  }
}

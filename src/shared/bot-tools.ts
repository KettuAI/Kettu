// The skills and MCP servers a Bot has of its own: what its list keeps, and the one rule for which
// items a session is handed. The items themselves are the library's, stored once per computer; a
// Bot only names the ones it carries. An item with an empty `agents` list goes to no session by
// itself, so only the Bots that list it carry it, and an older Kettu gives it to nobody.

import type { AgentId } from './agents'
import { displayTitle, skillTitle, type MarketServer, type MarketSkill } from './marketplace'
import { servedInProject, type McpProjects } from './mcp-insight'

export type BotToolKind = 'skill' | 'mcp'

/** One item of a Bot's list. It holds no key and no sign-in, so it can travel with the Bot. */
export interface BotToolItem {
  kind: BotToolKind
  /** The library's id on the computer it was added on. */
  id: string
  /** The library's name, which with `source` finds the item on another computer. */
  name: string
  title?: string
  source: MarketServer['source'] | MarketSkill['source']
  /** computer: it was installed there already; self: the Bot wrote it. Absent for one got for it. */
  via?: 'computer' | 'self'
  /** Workflow step tools name items without knowing the target computer's source; match any enabled source by name. */
  byName?: true
}

export type BotToolRef = Pick<BotToolItem, 'kind' | 'id'>

/** A change of a Bot's list, item by item, so two made together never drop each other. */
export interface BotToolsEdit {
  put?: BotToolItem[]
  remove?: BotToolRef[]
  /** What it removes also leaves the computer, where no other Bot and no other session has it. */
  uninstall?: true
}

/** On the line of something installed in a Bot's chat for that Bot alone; Undo goes by it. */
export interface BotToolReceipt {
  id: string
  name: string
  /** It was installed before, so Undo only takes it off the Bot's list. */
  had?: true
}

export function isBotToolReceipt(value: unknown): value is BotToolReceipt {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  return isText(o.id, MAX_ID) && isText(o.name, MAX_NAME) && (o.had === undefined || o.had === true)
}

/** What a Bot brings to its sessions: its list, and whether what is installed comes along. */
export interface BotToolSet {
  items: BotToolItem[]
  installed: boolean
}

export const MAX_BOT_TOOLS = 200
const MAX_ID = 512
const MAX_NAME = 200

const SKILL_SOURCES: readonly string[] = ['catalog', 'github', 'local', 'kettu', 'plugin']
const SERVER_SOURCES: readonly string[] = ['registry', 'manual', 'kettu', 'plugin']

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

function parseItem(value: unknown): BotToolItem | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  if (o.kind !== 'skill' && o.kind !== 'mcp') return null
  if (!isText(o.id, MAX_ID) || !isText(o.name, MAX_NAME)) return null
  const sources = o.kind === 'skill' ? SKILL_SOURCES : SERVER_SOURCES
  if (typeof o.source !== 'string' || !sources.includes(o.source)) return null
  return {
    kind: o.kind,
    id: o.id,
    name: o.name,
    ...(isText(o.title, MAX_NAME) && o.title !== o.name ? { title: o.title } : {}),
    source: o.source as BotToolItem['source'],
    ...(o.via === 'computer' || o.via === 'self' ? { via: o.via } : {}),
    ...(o.byName === true ? { byName: true as const } : {}),
  }
}

const same = (a: BotToolRef, b: BotToolRef): boolean => a.kind === b.kind && a.id === b.id

/** A list read from a file, a sync or a client: items that do not read are dropped. */
export function normalizeBotTools(value: unknown): BotToolItem[] {
  if (!Array.isArray(value)) return []
  const out: BotToolItem[] = []
  for (const raw of value) {
    const item = parseItem(raw)
    if (item && !out.some((other) => same(other, item))) out.push(item)
    if (out.length === MAX_BOT_TOOLS) break
  }
  return out
}

/** The set another computer sent with a session, or undefined when it is none. */
export function parseBotToolSet(value: unknown): BotToolSet | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const o = value as Record<string, unknown>
  if (!Array.isArray(o.items) || typeof o.installed !== 'boolean') return undefined
  return { items: normalizeBotTools(o.items), installed: o.installed }
}

/** The list after an edit: a put item takes the place it had, a new one goes last. */
export function editBotTools(
  items: readonly BotToolItem[],
  edit: { put?: unknown; remove?: unknown },
): BotToolItem[] {
  const removed = Array.isArray(edit.remove) ? (edit.remove as BotToolRef[]) : []
  const next = items.filter((item) => !removed.some((ref) => ref && same(ref, item)))
  for (const item of normalizeBotTools(edit.put)) {
    const at = next.findIndex((other) => same(other, item))
    if (at >= 0) next[at] = item
    else next.push(item)
  }
  return next.slice(0, MAX_BOT_TOOLS)
}

/** The fields of a Bot this module reads; a Bot from before them has neither. */
export interface BotToolFields {
  /** What it carries of its own. */
  ownTools?: BotToolItem[]
  /** Set only while the switch for what is installed on the computer is off. */
  installedTools?: false
}

/** The two fields as a Bot stores them: an empty list and a switch that is on leave no trace. */
export function storedBotTools(from: {
  ownTools?: unknown
  installedTools?: unknown
}): BotToolFields {
  const ownTools = normalizeBotTools(from.ownTools)
  return {
    ...(ownTools.length > 0 ? { ownTools } : {}),
    ...(from.installedTools === false ? { installedTools: false as const } : {}),
  }
}

function putBotTools(bot: BotToolFields, next: BotToolFields): void {
  delete bot.ownTools
  delete bot.installedTools
  Object.assign(bot, next)
}

export function changeBotTools(
  bot: BotToolFields,
  changes: { toolsEdit?: BotToolsEdit; installedTools?: boolean },
): void {
  if (changes.toolsEdit === undefined && changes.installedTools === undefined) return
  putBotTools(
    bot,
    storedBotTools({
      ownTools: changes.toolsEdit
        ? editBotTools(bot.ownTools ?? [], changes.toolsEdit)
        : bot.ownTools,
      installedTools: changes.installedTools ?? bot.installedTools,
    }),
  )
}

/** What a synced copy carries: both fields always, so one without them is an older Kettu's. */
export function syncedBotTools(bot: BotToolFields): {
  ownTools: BotToolItem[]
  installedTools: boolean
} {
  return { ownTools: bot.ownTools ?? [], installedTools: bot.installedTools !== false }
}

/** Takes the fields of a synced copy; one an older Kettu wrote says nothing about them. */
export function syncBotTools(
  bot: BotToolFields,
  item: { ownTools?: unknown; installedTools?: unknown },
): void {
  if (item.ownTools === undefined && item.installedTools === undefined) return
  putBotTools(bot, storedBotTools(item))
}

export function botToolSet(bot: BotToolFields): BotToolSet {
  return { items: bot.ownTools ?? [], installed: bot.installedTools !== false }
}

/** Whether a Bot's sessions differ in any way from an ordinary one. */
export function isPlainToolSet(set: BotToolSet): boolean {
  return set.installed && set.items.length === 0
}

type Kept = Pick<MarketServer | MarketSkill, 'id' | 'name' | 'source'> & { on?: boolean }

/** The library's item a Bot's list means: the one of its id, else of its source and name. */
export function findBotTool<T extends Kept>(item: BotToolItem, library: readonly T[]): T | null {
  if (item.byName) {
    return (
      library.find((kept) => kept.id === item.id && kept.on !== false) ??
      library.find((kept) => kept.name === item.name && kept.on !== false) ??
      library.find((kept) => kept.id === item.id) ??
      library.find((kept) => kept.name === item.name) ??
      null
    )
  }
  return (
    library.find((kept) => kept.id === item.id) ??
    library.find((kept) => kept.name === item.name && kept.source === item.source) ??
    null
  )
}

export interface BotToolLibrary {
  mcp: readonly MarketServer[]
  skills: readonly MarketSkill[]
}

/** A Bot's set against one computer's library. */
export interface BotCarry {
  skills: ReadonlySet<string>
  mcp: ReadonlySet<string>
  installed: boolean
  /** Items of the list this computer does not have. */
  missing: readonly BotToolItem[]
}

export function resolveBotTools(set: BotToolSet, library: BotToolLibrary): BotCarry {
  const skills = new Set<string>()
  const mcp = new Set<string>()
  const missing: BotToolItem[] = []
  for (const item of set.items) {
    const kept =
      item.kind === 'skill' ? findBotTool(item, library.skills) : findBotTool(item, library.mcp)
    if (!kept || (item.byName && !kept.on)) missing.push(item)
    else (item.kind === 'skill' ? skills : mcp).add(kept.id)
  }
  return { skills, mcp, installed: set.installed, missing }
}

/**
 * Whether a session is handed an item of the library. `carry` is its Bot's, null for an ordinary
 * session. An item is carried while it is on, and either the Bot lists it, whatever its agents and
 * projects, or it goes to all sessions of this agent and project and the Bot takes those.
 */
export function carriesTool(
  kind: BotToolKind,
  item: { id: string; on: boolean; agents: 'all' | readonly AgentId[]; projects?: McpProjects },
  carry: BotCarry | null,
  agentId: AgentId,
  /** Left out where the project does not matter, as for what an agent may get at all. */
  project?: string,
): boolean {
  if (!item.on) return false
  if (carry && (kind === 'skill' ? carry.skills : carry.mcp).has(item.id)) return true
  if (carry && !carry.installed) return false
  if (item.agents !== 'all' && !item.agents.includes(agentId)) return false
  return project === undefined || servedInProject(item.projects, project)
}

/** An item only chosen Bots carry. */
export function isForChosenBots(item: { agents: 'all' | readonly AgentId[] }): boolean {
  return item.agents !== 'all' && item.agents.length === 0
}

/** The items of the library to turn on, for chosen Bots alone, as Bots are given `items`. */
export function turnedOnForBots<T extends Kept & { on: boolean; agents: 'all' | AgentId[] }>(
  items: readonly BotToolItem[],
  library: readonly T[],
): T[] {
  return library
    .filter((kept) => !kept.on && items.some((item) => findBotTool(item, [kept]) !== null))
    .map((kept) => ({ ...kept, on: true, agents: [] }))
}

/** The list entry for an item of the library. */
export function botToolOf(
  kind: BotToolKind,
  item: MarketServer | MarketSkill,
  via?: BotToolItem['via'],
): BotToolItem {
  const title =
    kind === 'skill' ? skillTitle(item as MarketSkill) : (item as MarketServer).title || item.name
  return {
    kind,
    id: item.id,
    name: item.name,
    ...(title && title !== item.name ? { title: title.slice(0, MAX_NAME) } : {}),
    source: item.source,
    ...(via ? { via } : {}),
  }
}

export function botToolTitle(item: Pick<BotToolItem, 'name' | 'title'>): string {
  return item.title ?? displayTitle(item.name)
}

/**
 * What leaves the computer as a Bot lets go of `items`: those only chosen Bots carry that no other
 * Bot lists. One made by hand or by the Bot stays, as its files may be nowhere else, and so does a
 * plugin's, which goes with its plugin.
 */
export function uninstalledWith(
  items: readonly BotToolItem[],
  library: BotToolLibrary,
  others: readonly BotToolFields[],
  /** Also one whose files may be nowhere else, as Undo of its install takes it. */
  files = false,
): BotToolItem[] {
  return items.filter((item) => {
    if (item.source === 'plugin') return false
    if (!files && (item.via === 'self' || item.source === 'local')) return false
    const list: readonly (MarketServer | MarketSkill)[] =
      item.kind === 'skill' ? library.skills : library.mcp
    const kept = findBotTool(item, list)
    if (!kept || !isForChosenBots(kept)) return false
    return !others.some((bot) =>
      (bot.ownTools ?? []).some(
        (other) => other.kind === item.kind && findBotTool(other, list)?.id === kept.id,
      ),
    )
  })
}

/** The Bots whose list names an item of the library. */
export function botsWithTool<T extends BotToolFields>(
  bots: readonly T[],
  kind: BotToolKind,
  item: Kept,
): T[] {
  return bots.filter((bot) =>
    (bot.ownTools ?? []).some(
      (own) =>
        own.kind === kind &&
        (own.id === item.id || (own.name === item.name && own.source === item.source)),
    ),
  )
}

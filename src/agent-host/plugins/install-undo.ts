// Keep only the removed items' access choices with the previous Git package, never MCP specs.
import { isAgentId } from '@shared/agents'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { MAX_TOOLS_OFF, type McpProjects } from '@shared/mcp-insight'
import { isPluginNoticeKind, PLUGIN_CHANNEL_ID } from '@shared/plugin-channels'
import { pluginItem, pluginItemId } from '@shared/plugins'
import { parseProjects } from '../../main/settings-projects-schema'
import { isRecord } from './manifest-fields'
import type { PluginRecord } from './store'

export type ItemAccess = Pick<MarketSkill, 'on' | 'agents' | 'projects'>
type Access = Pick<ItemAccess, 'on' | 'agents'> & { projects: McpProjects | null }
type ServerAccess = Access & { toolsOff: string[]; terminal: boolean | null }

export interface RemovedSettings {
  skills: Record<string, Access>
  servers: Record<string, ServerAccess>
  channelKinds: PluginRecord['channelKinds']
}

/** Names remain independent of the access snapshot so a missing choice never means a new item. */
export type DynamicIds = Pick<PluginRecord['kept'], 'skills' | 'servers'>
export type PendingAccess = DynamicIds & { choices?: RemovedSettings }

export type ItemSettings = Pick<PluginRecord, 'wasOn' | 'channelKinds'> & {
  skills: ReadonlyMap<string, ItemAccess>
  servers: ReadonlyMap<
    string,
    ItemAccess & Pick<MarketServer, 'toolsOff' | 'terminal'> & { name?: string }
  >
}

/** A skill and a server can share a plugin item id. Keep Git's switches distinct across restarts. */
export function serverSwitch(record: Pick<PluginRecord, 'source'>, id: string): string {
  return record.source.kind === 'git' ? `mcp:${id}` : id
}

export function itemAccess(
  record: PluginRecord,
  kept: ItemAccess & Pick<MarketServer, 'toolsOff' | 'terminal'>,
  existing: boolean,
) {
  const git = record.source.kind === 'git'
  return {
    agents: kept.agents !== 'all' ? [...kept.agents] : ('all' as const),
    // A startup recall can hold the plugin before its individual switches are saved.
    on: !git && existing ? kept.on : record.enabled && kept.on,
    ...(kept.projects ? { projects: kept.projects } : {}),
    ...(git && kept.toolsOff?.length ? { toolsOff: kept.toolsOff } : {}),
    ...(git && kept.terminal !== undefined ? { terminal: kept.terminal } : {}),
  }
}

/** Keep switches only for items that actually made it into the library. */
export function applySwitches(record: PluginRecord, resume: string[], restore?: ItemSettings) {
  const switches = new Set([
    ...record.kept.skills,
    ...record.kept.servers.map((key) => serverSwitch(record, key)),
  ])
  record.wasOn = (restore ?? record).wasOn.filter((key) => switches.has(key))
  if (!record.enabled) record.wasOn = [...new Set([...record.wasOn, ...resume])]
  const channels = new Set(record.contents.channels?.map(({ id }) => id))
  record.channelKinds = Object.fromEntries(
    Object.entries((restore ?? record).channelKinds).filter(([id]) => channels.has(id)),
  )
}

function readAccess(raw: unknown): Access | undefined {
  if (!isRecord(raw) || typeof raw.on !== 'boolean') return
  const { agents } = raw
  if (agents !== 'all' && !(Array.isArray(agents) && agents.every(isAgentId))) return
  // Only an explicit null means all projects. A missing or malformed restriction fails closed.
  const projects = raw.projects === null ? null : parseProjects(raw.projects, 'projects', true)
  if (typeof projects === 'string') return
  return { on: raw.on, agents, projects }
}

export function readRemovedSettings(raw: unknown, id: string): RemovedSettings | undefined {
  if (!isRecord(raw)) return
  const result: RemovedSettings = { skills: {}, servers: {}, channelKinds: {} }
  if (isRecord(raw.skills))
    for (const [key, value] of Object.entries(raw.skills)) {
      const access = readAccess(value)
      if (access && pluginItem(key)?.pluginId === id) result.skills[key] = access
    }
  if (isRecord(raw.servers))
    for (const [key, value] of Object.entries(raw.servers)) {
      const access = readAccess(value)
      if (!access || !isRecord(value) || pluginItem(key)?.pluginId !== id) continue
      const { terminal, toolsOff } = value
      if (terminal !== null && typeof terminal !== 'boolean') continue
      if (
        !Array.isArray(toolsOff) ||
        toolsOff.length > MAX_TOOLS_OFF ||
        !toolsOff.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 128)
      )
        continue
      result.servers[key] = { ...access, terminal, toolsOff }
    }
  if (isRecord(raw.channelKinds))
    for (const [key, kinds] of Object.entries(raw.channelKinds)) {
      if (PLUGIN_CHANNEL_ID.test(key) && Array.isArray(kinds) && kinds.every(isPluginNoticeKind))
        result.channelKinds[key] = kinds
    }
  return result
}

type Before = ItemSettings & Pick<PluginRecord, 'enabled' | 'added'>

function saveAccess(
  removed: RemovedSettings,
  kind: keyof DynamicIds,
  id: string,
  item: (ItemAccess & Pick<MarketServer, 'toolsOff' | 'terminal'>) | undefined,
  on?: boolean,
) {
  if (!item) {
    delete removed[kind][id]
    return
  }
  const access = { on: on ?? item.on, agents: item.agents, projects: item.projects ?? null }
  if (kind === 'skills') removed.skills[id] = access
  else
    removed.servers[id] = {
      ...access,
      toolsOff: item.toolsOff ?? [],
      terminal: item.terminal ?? null,
    }
}

/** A script can remove an integration after the user has narrowed its access. */
export function rememberRemoval(
  record: PluginRecord,
  kind: keyof DynamicIds,
  id: string,
  item: MarketSkill | MarketServer | undefined,
) {
  const { previous } = record
  if (!previous) {
    const pending: PendingAccess = (record.pendingAccess ??= { skills: [], servers: [] })
    if (!pending[kind].includes(id)) pending[kind].push(id)
    const choices = (pending.choices ??= { skills: {}, servers: {}, channelKinds: {} })
    saveAccess(choices, kind, id, item)
    return
  }
  const dynamic: DynamicIds = (previous.dynamic ??= { skills: [], servers: [] })
  if (!dynamic[kind].includes(id)) dynamic[kind].push(id)
  const removed = (previous.removed ??= { skills: {}, servers: {}, channelKinds: {} })
  saveAccess(removed, kind, id, item)
}

/** Restore removed items only. Surviving items may have newer user restrictions. */
function removedSettings(record: PluginRecord, before: Before): RemovedSettings {
  const { kept, contents } = record
  const removed: RemovedSettings = {
    skills: {},
    servers: {},
    channelKinds: { ...before.channelKinds },
  }
  for (const kind of ['skills', 'servers'] as const) {
    for (const [id, item] of before[kind]) {
      if (kept[kind].includes(id)) continue
      const key = kind === 'servers' ? serverSwitch(record, id) : id
      saveAccess(removed, kind, id, item, before.enabled ? item.on : before.wasOn.includes(key))
    }
  }
  for (const channel of contents.channels ?? []) delete removed.channelKinds[channel.id]
  return removed
}

export function keepRemovedSettings(record: PluginRecord, before: Before) {
  const { previous } = record
  if (!previous) return
  previous.removed = removedSettings(record, before)
  const pending = record.pendingAccess
  // A script may take over an item the previous package declared, or vice versa.
  const dynamic: DynamicIds = { skills: [], servers: [] }
  for (const kind of ['skills', 'servers'] as const) {
    const ids = new Set(pending?.[kind])
    for (const { name } of before.added?.[kind] ?? []) ids.add(pluginItemId(record.id, name))
    for (const id of Object.keys(previous.removed[kind])) ids.add(id)
    dynamic[kind] = [...ids]
    for (const id of pending?.[kind] ?? []) {
      if (record.kept[kind].includes(id)) registered(record, kind, id)
    }
  }
  if (dynamic.skills.length || dynamic.servers.length) previous.dynamic = dynamic
}

/** Before replacing or dropping the previous package, keep access for items still awaiting registration. */
export function deferDynamicAccess(record: PluginRecord, before: Before, rollback = false) {
  const previous = record.previous
  if (record.source.kind !== 'git' || !previous) return
  const missing = (kind: keyof DynamicIds) => {
    const ids = new Set(previous.dynamic?.[kind])
    for (const id of record.pendingAccess?.[kind] ?? []) ids.add(id)
    // The user may have first used this integration in the version being rolled back.
    if (rollback) {
      for (const id of before[kind].keys()) ids.add(id)
      for (const { name } of before.added?.[kind] ?? []) ids.add(pluginItemId(record.id, name))
    }
    return [...ids].filter((id) => !record.kept[kind].includes(id))
  }
  const skills = missing('skills')
  const servers = missing('servers')
  if (!skills.length && !servers.length) {
    delete record.pendingAccess
    return
  }
  const latest = removedSettings(record, before)
  const choices: RemovedSettings = { skills: {}, servers: {}, channelKinds: {} }
  for (const id of skills) {
    const choice =
      latest.skills[id] ?? record.pendingAccess?.choices?.skills[id] ?? previous.removed?.skills[id]
    if (choice) choices.skills[id] = choice
  }
  for (const id of servers) {
    const choice =
      latest.servers[id] ??
      record.pendingAccess?.choices?.servers[id] ??
      previous.removed?.servers[id]
    if (choice) choices.servers[id] = choice
  }
  record.pendingAccess = { skills, servers, choices }
}

export function registrationAccess(
  record: PluginRecord,
  kind: keyof DynamicIds,
  id: string,
): ItemAccess & Pick<MarketServer, 'terminal' | 'toolsOff'> & { name?: string } {
  const { pendingAccess, previous } = record
  const pending = pendingAccess && pendingAccess[kind].includes(id)
  const removed = previous?.dynamic?.[kind].includes(id)
  if (!pending && !removed) {
    // Marketplace may have saved a removal while the Git inventory still names the item.
    const known =
      record.source.kind === 'git' &&
      (record.kept[kind].includes(id) ||
        record.added?.[kind].some(({ name }) => pluginItemId(record.id, name) === id))
    if (!known) return { agents: 'all', on: true }
  }
  const choices = pending ? pendingAccess.choices : removed ? previous?.removed : undefined
  const server = kind === 'servers' ? choices?.servers[id] : undefined
  const choice = kind === 'skills' ? choices?.skills[id] : server
  if (!choice) return { agents: [], on: false, ...(kind === 'servers' ? { terminal: false } : {}) }
  return {
    on: choice.on,
    agents: choice.agents === 'all' ? 'all' : [...choice.agents],
    ...(choice.projects ? { projects: choice.projects } : {}),
    ...(server?.toolsOff.length ? { toolsOff: [...server.toolsOff] } : {}),
    ...(server && server.terminal !== null ? { terminal: server.terminal } : {}),
  }
}

export function registered(record: PluginRecord, kind: keyof DynamicIds, id: string) {
  if (!record.kept[kind].includes(id)) record.kept[kind].push(id)
  // From now on the live item owns the choice. Never revive an older grant if it disappears.
  delete record.previous?.removed?.[kind][id]
  const pending = record.pendingAccess
  if (!pending) return
  pending[kind] = pending[kind].filter((key) => key !== id)
  delete pending.choices?.[kind][id]
  if (!pending.skills.length && !pending.servers.length) delete record.pendingAccess
}

export function settingsForRollback(
  record: PluginRecord,
  contents: PluginRecord['contents'],
  current: ItemSettings,
): ItemSettings | undefined {
  if (record.source.kind !== 'git') return
  const removed = record.previous?.removed
  const skills = new Map(current.skills)
  const servers = new Map(current.servers)
  const wasOn = new Set(record.wasOn)
  const restore = (id: string, choice: Access | undefined): ItemAccess => {
    wasOn.delete(id)
    if (!choice) return { on: false, agents: [] }
    if (choice.on && !record.enabled) wasOn.add(id)
    return {
      on: record.enabled && choice.on,
      agents: choice.agents,
      ...(choice.projects ? { projects: choice.projects } : {}),
    }
  }
  for (const skill of contents.skills) {
    const id = pluginItemId(record.id, skill.name)
    if (!skills.has(id)) skills.set(id, restore(id, removed?.skills[id]))
  }
  for (const server of contents.servers) {
    const id = pluginItemId(record.id, server.name)
    if (servers.has(id)) continue
    const choice = removed?.servers[id]
    servers.set(id, {
      ...restore(serverSwitch(record, id), choice),
      toolsOff: choice?.toolsOff,
      terminal: choice ? (choice.terminal ?? undefined) : false,
    })
  }
  const channelKinds = { ...removed?.channelKinds, ...record.channelKinds }
  return { skills, servers, wasOn: [...wasOn], channelKinds }
}

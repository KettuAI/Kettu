// Applying synced MCP server, skill ref, and custom skill upserts while reporting name conflicts.

import {
  normalizeLocalCustomSkillId,
  withLocalAgents,
  type HostConfigSyncBridge,
  type HostSyncCustomSkillItem,
} from '@shared/config-sync-bridge'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { SyncApplyItemOutcome } from './manager'
import type { PortableMcpItem, PortableSkillItem } from './provider'

export interface MarketApplyLogger {
  warn(message: string): void
}

export interface PendingMcpServerUpsert {
  itemId: string
  item: Extract<PortableMcpItem, { kind: 'server' }>
}

export interface PendingSkillRefUpsert {
  itemId: string
  item: Extract<PortableSkillItem, { kind: 'ref' }>
}

/**
 * What a kept skill has on this device alone: the name to show and the projects it goes to, which
 * are folders here. They are not synced, since a version that does not know them would send the
 * skill back without them.
 */
function localParts(
  list: readonly MarketSkill[],
  id: string,
  name: string,
): Pick<MarketSkill, 'displayName' | 'projects'> {
  const kept = list.find((skill) => skill.id === id)
  return {
    ...(kept?.displayName !== undefined && kept.name === name
      ? { displayName: kept.displayName }
      : {}),
    ...(kept?.projects ? { projects: structuredClone(kept.projects) } : {}),
  }
}

/**
 * Updates or appends a market entry by stable id. Returns false without modifying the list when
 * another local entry already uses the same name so settings validation does not fail the batch.
 */
function upsertMarketEntryById<T extends Pick<MarketServer, 'id' | 'name' | 'agents'>>(
  list: T[],
  entry: T,
  kind: 'mcp' | 'skill',
  log?: MarketApplyLogger,
): boolean {
  const existingIdx = list.findIndex((item) => item.id === entry.id)
  const nameConflict = list.find((item) => item.id !== entry.id && item.name === entry.name)
  if (nameConflict) {
    log?.warn(
      `Skipped synced ${kind} "${entry.id}" because name "${entry.name}" conflicts with local "${nameConflict.id}"`,
    )
    return false
  }
  const existing = list[existingIdx]
  if (existing) {
    list[existingIdx] = { ...entry, agents: withLocalAgents(entry.agents, existing.agents) }
  } else {
    list.push(entry)
  }
  return true
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Applies synced MCP server upserts after deletes and records `name_conflict` failures so
 * skipped items stay `pendingApply` instead of emitting DELETE tombstones on the next scan.
 */
export function applySyncedMcpServerUpserts(params: {
  upserts: readonly PendingMcpServerUpsert[]
  ensureList: () => MarketServer[]
  outcomes: SyncApplyItemOutcome[]
  log?: MarketApplyLogger
}): boolean {
  let mutated = false
  for (const { itemId, item: mcpItem } of params.upserts) {
    const list = params.ensureList()
    const existing = list.find((item) => item.id === mcpItem.id)
    const nextEntry: MarketServer = {
      id: mcpItem.id,
      name: mcpItem.name,
      title: mcpItem.title,
      source: mcpItem.source,
      version: mcpItem.version,
      spec: structuredClone(mcpItem.spec),
      agents: mcpItem.agents === 'all' ? 'all' : [...mcpItem.agents],
      on: mcpItem.on,
      ...(mcpItem.run !== undefined ? { run: structuredClone(mcpItem.run) } : {}),
      ...(mcpItem.toolsOff !== undefined ? { toolsOff: [...mcpItem.toolsOff] } : {}),
      ...(existing?.projects !== undefined ? { projects: structuredClone(existing.projects) } : {}),
      ...(existing?.importedFrom !== undefined
        ? { importedFrom: structuredClone(existing.importedFrom) }
        : {}),
      ...(existing?.importedWith !== undefined
        ? { importedWith: structuredClone(existing.importedWith) }
        : {}),
      ...(mcpItem.terminal !== undefined ? { terminal: mcpItem.terminal } : {}),
    }
    if (upsertMarketEntryById(list, nextEntry, 'mcp', params.log)) {
      mutated = true
    } else {
      params.outcomes.push({
        domain: 'mcp',
        itemId,
        status: 'failed',
        reason: 'name_conflict',
      })
    }
  }
  return mutated
}

/**
 * Applies synced skill ref upserts after deletes and records `name_conflict` failures so
 * skipped items stay `pendingApply` instead of emitting DELETE tombstones on the next scan.
 */
export function applySyncedSkillRefUpserts(params: {
  upserts: readonly PendingSkillRefUpsert[]
  ensureList: () => MarketSkill[]
  outcomes: SyncApplyItemOutcome[]
  log?: MarketApplyLogger
}): boolean {
  let mutated = false
  for (const { itemId, item: skillItem } of params.upserts) {
    const list = params.ensureList()
    const nextEntry: MarketSkill = {
      id: skillItem.id,
      name: skillItem.name,
      ...localParts(list, skillItem.id, skillItem.name),
      description: skillItem.description,
      source: skillItem.source,
      origin: skillItem.origin,
      version: skillItem.version,
      agents: skillItem.agents === 'all' ? 'all' : [...skillItem.agents],
      on: skillItem.on,
    }
    if (upsertMarketEntryById(list, nextEntry, 'skill', params.log)) {
      mutated = true
    } else {
      params.outcomes.push({
        domain: 'skills',
        itemId,
        status: 'failed',
        reason: 'name_conflict',
      })
    }
  }
  return mutated
}

/**
 * Stage 1 custom skill apply: filters out name-conflicting custom skills before writing files on
 * agent-host, writes remaining custom skills atomically, and merges metadata into settings.
 */
export async function applySyncedCustomSkillUpserts(params: {
  upserts: readonly HostSyncCustomSkillItem[]
  itemIds: readonly string[]
  currentSkills: readonly MarketSkill[]
  ensureList: () => MarketSkill[]
  agentHost?: HostConfigSyncBridge
  outcomes: SyncApplyItemOutcome[]
  log?: MarketApplyLogger
}): Promise<{ mutated: boolean; touched: boolean }> {
  if (params.upserts.length === 0) return { mutated: false, touched: false }

  if (!params.agentHost) {
    params.log?.warn(
      `Skipped ${params.upserts.length} synced custom skill(s) because agent-host bridge is unavailable`,
    )
    for (const itemId of params.itemIds) {
      params.outcomes.push({
        domain: 'skills',
        itemId,
        status: 'failed',
        reason: 'agent_host_unavailable',
      })
    }
    return { mutated: false, touched: false }
  }

  const pendingUpserts: HostSyncCustomSkillItem[] = []
  const pendingIds: string[] = []
  const pendingNames = new Map<string, string>()
  for (let i = 0; i < params.upserts.length; i++) {
    const skill = params.upserts[i]!
    const itemId = params.itemIds[i]!
    const localId = normalizeLocalCustomSkillId(skill.id)
    const existingConflict = params.currentSkills.find(
      (item) => item.id !== localId && item.id !== skill.id && item.name === skill.name,
    )
    const batchConflictId = pendingNames.get(skill.name)
    const conflictId =
      existingConflict?.id ??
      (batchConflictId && batchConflictId !== localId ? batchConflictId : null)
    if (conflictId) {
      params.log?.warn(
        `Skipped synced skill "${localId}" because name "${skill.name}" conflicts with local "${conflictId}"`,
      )
      params.outcomes.push({
        domain: 'skills',
        itemId,
        status: 'failed',
        reason: 'name_conflict',
      })
      continue
    }
    pendingNames.set(skill.name, localId)
    pendingUpserts.push(skill)
    pendingIds.push(itemId)
  }

  if (pendingUpserts.length === 0) return { mutated: false, touched: false }

  const stage1 = await params.agentHost
    .applyChanges({ customSkillUpserts: pendingUpserts })
    .catch((error: unknown) => {
      params.log?.warn(`Failed to write synced custom skills: ${errorMessage(error)}`)
      return null
    })
  if (!stage1) {
    params.log?.warn('agent-host unavailable while writing custom skills; skipped metadata update')
    for (const itemId of pendingIds) {
      params.outcomes.push({
        domain: 'skills',
        itemId,
        status: 'failed',
        reason: 'agent_host_unavailable',
      })
    }
    return { mutated: false, touched: false }
  }

  for (const warning of stage1.warnings) params.log?.warn(warning)
  const stage1Outcomes = stage1.outcomes?.customSkillUpserts
  const outcomeByOriginalId = new Map<string, SyncApplyItemOutcome>()
  const outcomeByLocalId = new Map<string, SyncApplyItemOutcome>()
  for (let i = 0; i < pendingIds.length; i++) {
    const skill = pendingUpserts[i]!
    const outcome = stage1Outcomes?.[i]
    const recorded: SyncApplyItemOutcome = {
      domain: 'skills',
      itemId: pendingIds[i]!,
      status: outcome?.status ?? 'applied',
      ...(outcome?.reason ? { reason: outcome.reason } : {}),
    }
    params.outcomes.push(recorded)
    outcomeByOriginalId.set(skill.id, recorded)
    outcomeByLocalId.set(normalizeLocalCustomSkillId(skill.id), recorded)
  }

  let mutated = false
  let touched = false
  if (stage1.appliedCustomSkills.length > 0) {
    const list = params.ensureList()
    for (const applied of stage1.appliedCustomSkills) {
      const entry: MarketSkill = {
        id: applied.id,
        name: applied.name,
        ...localParts(list, applied.id, applied.name),
        description: applied.description,
        source: 'local',
        origin: applied.managedDir,
        version: null,
        agents: applied.agents === 'all' ? 'all' : [...applied.agents],
        on: applied.on,
      }
      if (upsertMarketEntryById(list, entry, 'skill', params.log)) {
        mutated = true
        touched = true
      } else {
        const recorded =
          (applied.originalId ? outcomeByOriginalId.get(applied.originalId) : undefined) ??
          outcomeByLocalId.get(applied.id)
        if (recorded) {
          recorded.status = 'failed'
          recorded.reason = 'name_conflict'
        }
      }
    }
  }
  return { mutated, touched }
}

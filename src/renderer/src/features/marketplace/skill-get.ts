// Getting a skill: at once with Undo when there is nothing to decide, otherwise a confirmation
// panel that waits in a queue, one panel each.

import { create } from 'zustand'
import { kettuId } from '@shared/market-community'
import { type CatalogSkill, type SkillSource } from '@shared/marketplace'
import {
  asksBeforeGetting,
  emptyGetQueue,
  enqueueGets,
  skillTrust,
  type GetQueue,
  type GetTrust,
} from '@shared/marketplace-get'
import type { HostScope } from '@renderer/stores/host-scope'
import { installSkill } from './actions'

/** A skill to get, with what decides whether it asks first. */
export interface SkillGet {
  source: SkillSource
  /** The id the row or page that asked marks as busy. */
  busyId: string
  name: string
  trust: GetTrust
  /** Its `allowed-tools`. */
  tools: readonly string[]
  /** Where it comes from, as the panel names it: a repository, a listing or a publisher. */
  sourceLabel: string
}

export interface Waiting extends SkillGet {
  hostId: string | null
  forBot?: HostScope['forBot']
}

/** A skill of the catalog, as getSkill takes it. */
export function catalogSkillGet(skill: CatalogSkill): SkillGet {
  return {
    source: { kind: 'catalog', id: skill.id },
    busyId: skill.id,
    name: skill.name,
    trust: skillTrust(skill),
    tools: skill.allowedTools ?? [],
    sourceLabel: skill.publisher || skill.repository.replace(/^https?:\/\/github\.com\//i, ''),
  }
}

/** A skill listed on the Kettu Marketplace, as getSkill takes it. */
export function listingSkillGet(item: {
  id: string
  name: string
  handle: string
  slug: string
  official: boolean
  visibility?: string | null
}): SkillGet {
  return {
    source: { kind: 'kettu', id: item.id },
    busyId: kettuId(item.id),
    name: item.name,
    trust: skillTrust(item),
    tools: [],
    sourceLabel: `@${item.handle}/${item.slug}`,
  }
}

export const useSkillAsks = create<{ queue: GetQueue<Waiting> }>(() => ({ queue: emptyGetQueue() }))

export const keyOf = (item: Waiting) =>
  `${item.hostId ?? 'local'}|${item.forBot?.id ?? ''}|${JSON.stringify(item.source)}`

/**
 * Gets a skill: one from a trusted source without `allowed-tools` installs for every agent at
 * once, with Undo; any other waits for its confirmation panel. True when it installed now.
 */
export async function getSkill(scope: HostScope, skill: SkillGet): Promise<boolean> {
  const asks = asksBeforeGetting({
    kind: 'skill',
    source: skill.source.kind,
    trust: skill.trust,
    allowedTools: skill.tools.length,
  })
  if (!asks) return installSkill(scope, skill.source, 'all', skill.busyId)
  const waiting: Waiting = { ...skill, hostId: scope.hostId, forBot: scope.forBot }
  useSkillAsks.setState((s) => ({ queue: enqueueGets(s.queue, [waiting], keyOf) }))
  return false
}

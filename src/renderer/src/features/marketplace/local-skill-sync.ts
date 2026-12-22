// Syncing skills added from local folders with those folders: one or all that changed, with a
// question first for those whose new version lets agents use more tools without asking.

import { create } from 'zustand'
import { skillTitle, type MarketSkill } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import type { HostScope } from '@renderer/stores/host-scope'
import { busyKey, setBusy } from '@renderer/stores/marketplace'

const t = i18n.getFixedT(null, 'marketplace')

/** A skill whose sync waits for the user, with the digest of the content they are asked about. */
export interface LocalSkillAsk {
  skill: MarketSkill
  tools: readonly string[]
  digest: string
}

export const useLocalSkillAsks = create<{
  waiting: { scope: HostScope; asks: readonly LocalSkillAsk[] } | null
}>(() => ({ waiting: null }))

/**
 * Syncs skills with their local folders and says how each went that did not. `confirmed` holds the
 * digest of what the user agreed to, by skill id.
 */
export async function syncLocalSkills(
  scope: HostScope,
  skills: readonly MarketSkill[],
  confirmed?: ReadonlyMap<string, string>,
): Promise<void> {
  const market = scope.useMarketplaceStore
  const { busy } = market.getState()
  const wanted = skills.filter((skill) => !busy.includes(busyKey('skill', skill.id)))
  if (wanted.length === 0) return
  const warn = (skill: MarketSkill, error: string) =>
    toast(t('skills.source.syncFailed', { name: skillTitle(skill), error }), undefined, {
      tone: 'warning',
    })
  for (const skill of wanted) setBusy(market, busyKey('skill', skill.id), true)
  try {
    const { results } = await scope.request('market.syncLocalSkills', {
      items: wanted.map(({ id }) => {
        const digest = confirmed?.get(id)
        return { id, ...(digest === undefined ? {} : { confirmed: digest }) }
      }),
    })
    const synced: MarketSkill[] = []
    const same: MarketSkill[] = []
    const failed: string[] = []
    const asks: LocalSkillAsk[] = []
    for (const result of results) {
      const skill = wanted.find((item) => item.id === result.id)
      if (!skill) continue
      if (result.status === 'synced') synced.push(skill)
      else if (result.status === 'same') same.push(skill)
      else if (result.status === 'confirm') {
        asks.push({ skill, tools: result.tools, digest: result.digest })
      } else {
        failed.push(skill.id)
        warn(skill, result.reason)
      }
    }
    market.getState().markLocalSkillsSynced([...synced, ...same].map((skill) => skill.id))
    if (failed.length > 0) void market.getState().loadLocalSkillSources(failed)
    if (asks.length > 0) useLocalSkillAsks.setState({ waiting: { scope, asks } })
    if (synced.length > 0) {
      toast(
        synced.length === 1
          ? t('skills.source.synced', { name: skillTitle(synced[0]!) })
          : t('skills.source.syncedAll', { count: synced.length }),
        undefined,
        { tone: 'success' },
      )
    } else if (same.length > 0 && failed.length === 0 && asks.length === 0) {
      toast(
        same.length === 1
          ? t('skills.source.same', { name: skillTitle(same[0]!) })
          : t('skills.source.sameAll'),
      )
    }
  } catch (error) {
    toast(t('skills.source.syncAllFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
    void market.getState().loadLocalSkillSources(wanted.map((skill) => skill.id))
  } finally {
    for (const skill of wanted) setBusy(market, busyKey('skill', skill.id), false)
  }
}

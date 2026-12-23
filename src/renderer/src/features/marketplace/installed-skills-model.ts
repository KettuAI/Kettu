// Pure data model and enrichment hook for Marketplace › Installed › Skills.

import { useInstalledText } from './use-item-text'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { listingIdOf, type CommunityItem } from '@shared/market-community'
import {
  catalogSkillId,
  type CatalogSkill,
  type LocalSkillSource,
  type MarketSkill,
} from '@shared/marketplace'
import {
  formatCatalogPublisher,
  inferSkillScenario,
  summarizeListDescription,
  type SkillScenario,
} from '@shared/marketplace-discover'
import { evaluateSkillUsage, type EvaluatedSkillUsage } from '@shared/skill-usage'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { formatPublisherLabel } from './discover-model'
import { useChoosableAgents } from './hooks'
import { updateFor } from './model'
import { usePublishedStore } from './published-hooks'
import { skillSubject, type TileSubject } from './tile-art'

export type SkillGroupBy = 'use' | 'publisher' | 'none'
export type InstalledSkillUseGroup = SkillScenario | 'other'

export const SKILL_USE_DOT_VAR: Record<InstalledSkillUseGroup, string> = {
  docs: 'var(--tile-sky)',
  frontend: 'var(--tile-pink)',
  backend: 'var(--tile-teal)',
  mobile: 'var(--tile-cyan)',
  dev: 'var(--tile-violet)',
  security: 'var(--tile-amber)',
  other: 'var(--thread-faint)',
}

const COMMUNITY_CATEGORY_TO_SCENARIO: Record<string, SkillScenario> = {
  documents: 'docs',
  docs: 'docs',
  frontend: 'frontend',
  design: 'frontend',
  backend: 'backend',
  cloud: 'backend',
  mobile: 'mobile',
  development: 'dev',
  dev: 'dev',
  automation: 'dev',
  research: 'docs',
  security: 'security',
}

export interface EnrichedInstalledSkill {
  skill: MarketSkill
  title: string
  summary: string
  publisherKey: string
  publisherName: string
  publisherVerified: boolean
  isYou: boolean
  isPublishedByYou: boolean
  useGroup: InstalledSkillUseGroup
  tileSubject: TileSubject
  usage: EvaluatedSkillUsage
  hasUpdate: boolean
  updating: boolean
  /** How it compares with the local folder it was added from, when it has one. */
  source: LocalSkillSource | null
}

/** Formats a short calendar date relative to `now` (Today, Yesterday, or Dec 17). */
export function formatShortCalendarDate(
  timestamp: number,
  now: number,
  locale: string,
  todayLabel: string,
  yesterdayLabel: string,
): string {
  const nowDate = new Date(now)
  const target = new Date(timestamp)
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime()
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime()
  const diffDays = Math.round((startOfToday - startOfTarget) / (24 * 60 * 60 * 1000))
  if (diffDays === 0) return todayLabel
  if (diffDays === 1) return yesterdayLabel
  const sameYear = target.getFullYear() === nowDate.getFullYear()
  return new Intl.DateTimeFormat(
    locale,
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' },
  ).format(target)
}

/** Computes enriched Installed Skill metadata including catalog use group, publisher-zero, and usage. */
export function useEnrichedInstalledSkills(skills: readonly MarketSkill[]): {
  items: EnrichedInstalledSkill[]
  unusedCount: number
  now: number
} {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const catalog = useMarketplaceStore((s) => s.skills?.catalog)
  const communityPages = useMarketplaceStore((s) => s.communityPages)
  const communityInstalled = useMarketplaceStore((s) => s.communityInstalled)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const localSources = useMarketplaceStore((s) => s.localSkillSources)
  const skillUsage = useMarketplaceStore((s) => s.skillUsage)
  const busyList = useMarketplaceStore((s) => s.busy)
  const enabledAgents = useChoosableAgents()
  const publishedStore = usePublishedStore()
  const mineListings = publishedStore((s) => s.published?.mine?.listings)
  const texts = useInstalledText()
  const [now] = useState(() => Date.now())

  return useMemo(() => {
    const enabledAgentIds = enabledAgents.map((a) => a.id)
    const catalogById = new Map<string, CatalogSkill>()
    for (const item of catalog ?? []) catalogById.set(item.id, item)

    const communityById = new Map<string, CommunityItem>()
    for (const page of Object.values(communityPages)) {
      for (const item of page.items) communityById.set(item.id, item)
      for (const item of page.yours) communityById.set(item.id, item)
    }

    const mineIds = new Set<string>()
    const mineSlugs = new Set<string>()
    for (const listing of mineListings ?? []) {
      if (listing.kind === 'skill') {
        mineIds.add(listing.id)
        mineSlugs.add(listing.slug)
      }
    }

    const busySet = new Set(busyList)
    const standings = communityInstalled?.standings
    const youLabel = t('installedView.skillsTab.you')

    const items: EnrichedInstalledSkill[] = skills.map((skill) => {
      const cat = skill.source === 'catalog' ? catalogById.get(skill.id) : undefined
      const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
      const comm = listingId ? communityById.get(listingId) : undefined

      const isPublishedByYou = Boolean(
        (listingId && mineIds.has(listingId)) ||
        (skill.source === 'local' && mineSlugs.has(skill.name)),
      )

      // Publisher-zero: verification strictly comes from existing catalog/community metadata.
      let publisherName: string
      let publisherVerified = false
      let isYou = false

      if (isPublishedByYou) {
        publisherName = youLabel
        isYou = true
      } else if (cat) {
        publisherVerified = Boolean(
          cat.official || cat.trust === 'official' || cat.trust === 'verified',
        )
        publisherName = formatCatalogPublisher(cat.publisher) || cat.publisher
      } else if (comm) {
        publisherVerified = comm.official === true
        publisherName = formatPublisherLabel(comm.handle, publisherVerified)
      } else if (skill.source === 'catalog') {
        const parsed = catalogSkillId(skill.id)
        const owner = parsed?.repository.split('/')[0] ?? ''
        publisherName = formatCatalogPublisher(owner) || owner || t('kind.skill')
      } else if (skill.source === 'kettu') {
        const match = /^@([^/]+)/.exec(skill.origin)
        const handle = match?.[1] ?? ''
        publisherName = handle ? `@${handle}` : t('kind.skill')
      } else if (skill.source === 'github') {
        const match = /github\.com\/([^/]+)/i.exec(skill.origin)
        const owner = match?.[1] ?? ''
        publisherName = formatCatalogPublisher(owner) || 'GitHub'
      } else if (skill.source === 'plugin') {
        publisherName = skill.origin || t('kind.plugin')
      } else {
        publisherName = youLabel
        isYou = true
      }

      // Use category: comes from the catalog entry (or community category); folder/GitHub/import
      // skills without one go to Other.
      let useGroup: InstalledSkillUseGroup = 'other'
      if (cat) {
        useGroup = inferSkillScenario(cat)
      } else if (comm?.category && COMMUNITY_CATEGORY_TO_SCENARIO[comm.category]) {
        useGroup = COMMUNITY_CATEGORY_TO_SCENARIO[comm.category]!
      }

      const usage = evaluateSkillUsage(
        skill,
        skillUsage?.usage[skill.id],
        enabledAgentIds,
        now,
        skillUsage?.trackedSince,
      )

      const hasSkillUpdate = Boolean(skillUpdates[skill.id]?.hasUpdate)
      const communityVer = listingId ? updateFor(standings?.[listingId], skill.version) : null
      const hasUpdate = hasSkillUpdate || Boolean(communityVer)
      const updating = busySet.has(busyKey('skill', skill.id))

      return {
        skill,
        title: texts.skill(skill).name,
        summary: summarizeListDescription(texts.skill(skill).description) ?? '',
        publisherKey: publisherName.toLowerCase(),
        publisherName,
        publisherVerified,
        isYou,
        isPublishedByYou,
        useGroup,
        tileSubject: skillSubject(skill.name, useGroup === 'other' ? undefined : useGroup),
        usage,
        hasUpdate,
        updating,
        source: localSources[skill.id] ?? null,
      }
    })

    const unusedCount = items.filter((item) => item.usage.unusedIn30Days).length
    return { items, unusedCount, now }
  }, [
    skills,
    catalog,
    communityPages,
    communityInstalled?.standings,
    skillUpdates,
    localSources,
    skillUsage,
    busyList,
    enabledAgents,
    mineListings,
    now,
    t,
    texts,
  ])
}

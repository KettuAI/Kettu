// Pure catalog shaping for Discover: maps real MCP servers, skills, workflows and plugins
// into use-based sections, Featured picks, Workflows groups and search counts without
// fabricating entries or counts.

import type { CatalogServer, CatalogSkill, MarketCatalog, MarketSkills } from '@shared/marketplace'
import {
  communityDescription,
  communityName,
  mergeCommunityLocales,
  workflowLocalesToMarket,
  type CommunityItem,
} from '@shared/market-community'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import type { WireWorkflowEntry } from '@shared/workflow'
import { currentLocale } from '@renderer/lib/i18n'
import { displayTitle } from '@shared/marketplace'
import {
  SKILL_SCENARIO_ORDER,
  formatCatalogPublisher,
  inferSkillScenario,
  scoreSearchCandidate,
  splitHighlightSegments,
  type HighlightSegment,
  type SkillScenario,
  type SkillSort,
} from '@shared/marketplace-discover'
import type { CommunityPages, MarketSearchState } from '@renderer/stores/marketplace'
import { communityScopeKey } from '@renderer/stores/marketplace'
import type { MarketplaceInstalledTab } from '@renderer/stores/view'
import {
  catalogServers,
  fromCatalog,
  itemKey,
  matchesQuery,
  matchesText,
  oauthFlow,
  skillMatches,
} from './model'
import { nativePluginItemKey } from './native-plugin-hooks'
import {
  communitySubject,
  kettuPluginSubject,
  serverSubject,
  skillSubject,
  workflowSubject,
  type TileSubject,
} from './tile-art'
import {
  kettuPublisher,
  workflowDescription,
  workflowGroup,
  workflowMatches,
  workflowName,
} from './workflow-model'

export {
  SKILL_SCENARIO_ORDER,
  formatCatalogPublisher,
  inferSkillScenario,
  splitHighlightSegments,
  type HighlightSegment,
  type SkillScenario,
  type SkillSort,
}

export type DiscoverKind = 'all' | 'plugins' | 'skills' | 'mcp' | 'workflow' | 'themes'

export function discoverKindToInstalledSubtab(kind: DiscoverKind): MarketplaceInstalledTab {
  if (kind === 'all') return 'overview'
  if (kind === 'workflow') return 'workflows'
  return kind
}

export function installedSubtabToDiscoverKind(subtab: MarketplaceInstalledTab): DiscoverKind {
  if (subtab === 'plugins' || subtab === 'skills' || subtab === 'mcp' || subtab === 'themes') {
    return subtab
  }
  if (subtab === 'workflows') return 'workflow'
  return 'all'
}

export type DiscoverUseGroup = 'development' | 'design' | 'documents' | 'bots'

export const DISCOVER_USE_ORDER: readonly DiscoverUseGroup[] = [
  'development',
  'design',
  'documents',
  'bots',
]

export type DiscoverEntry =
  | { kind: 'mcp'; key: string; title: string; subject: TileSubject; server: CatalogServer }
  | { kind: 'skill'; key: string; title: string; subject: TileSubject; skill: CatalogSkill }
  | {
      kind: 'workflow'
      key: string
      title: string
      subject: TileSubject
      workflow: WireWorkflowEntry
    }
  | { kind: 'community'; key: string; title: string; subject: TileSubject; item: CommunityItem }
  | { kind: 'native'; key: string; title: string; subject: TileSubject; plugin: NativePluginRecord }

export interface DiscoverSources {
  catalog: MarketCatalog | null
  catalogPending: boolean
  skills: MarketSkills | null
  skillsPending: boolean
  workflows: WireWorkflowEntry[]
  workflowsPending: boolean
  nativePlugins: NativePluginRecord[]
  search: MarketSearchState | null
  communityPages: Record<string, CommunityPages>
}

export interface DiscoverSectionModel {
  id: string
  titleKey: string
  subtitleKey?: string
  /** Real count shown next to the title when the section is not Featured. */
  showCount?: boolean
  /** Preview limit on the Discover home view before clicking See all. */
  previewLimit?: number
  entries: DiscoverEntry[]
  pending: number
  /** Whether the community backing this section has more pages on the server. */
  hasMorePages?: boolean
  communityScope?: {
    kind?: 'agent-plugin' | 'skill' | 'mcp-server' | 'workflow' | 'theme' | 'avatar-pack'
    q?: string
  }
}

export const mcpEntry = (server: CatalogServer): DiscoverEntry => ({
  kind: 'mcp',
  key: itemKey({ kind: 'mcp', id: server.id }),
  title: server.title,
  subject: serverSubject(server),
  server,
})

export const skillEntry = (skill: CatalogSkill): DiscoverEntry => ({
  kind: 'skill',
  key: itemKey({ kind: 'skill', id: skill.id }),
  title: displayTitle(skill.name),
  subject: skillSubject(skill.name, inferSkillScenario(skill)),
  skill,
})

export const workflowEntry = (
  workflow: WireWorkflowEntry,
  locale: string = currentLocale(),
): DiscoverEntry => ({
  kind: 'workflow',
  key: itemKey({ kind: 'workflow', id: workflow.id }),
  title: workflowName(workflow, locale),
  subject: workflowSubject(workflow),
  workflow,
})

export const communityEntry = (
  item: CommunityItem,
  locale: string = currentLocale(),
): DiscoverEntry => ({
  kind: 'community',
  key: itemKey({ kind: 'community', id: item.id }),
  title: communityName(item, locale),
  subject: communitySubject(item),
  item,
})

export const nativePluginEntry = (
  plugin: NativePluginRecord,
  locale: string = currentLocale(),
): DiscoverEntry => {
  const text = nativePluginLocaleText(plugin.manifest, locale)
  return {
    kind: 'native',
    key: nativePluginItemKey(plugin.id),
    title: text.title,
    subject: kettuPluginSubject({ name: plugin.manifest.name }),
    plugin,
  }
}

/** 建立已安装社区工作流的 listingId -> entry 索引，用于为目录条目补齐工作流自带多语言字段。 */
function installedWorkflowByListing(
  workflows: readonly WireWorkflowEntry[],
): Map<string, WireWorkflowEntry> {
  const map = new Map<string, WireWorkflowEntry>()
  for (const entry of workflows) {
    if (entry.origin?.kind === 'community') {
      map.set(entry.origin.listingId, entry)
    }
  }
  return map
}

/** 若该社区工作流已在本地安装且自带 workflow.yaml 多语言字段，合并补充到 item.locales 缺失项。 */
function withInstalledWorkflowLocales(
  item: CommunityItem,
  installed: WireWorkflowEntry | undefined,
): CommunityItem {
  const wf = item.kind === 'workflow' ? installed?.workflow : null
  if (!wf) return item
  return mergeCommunityLocales(item, workflowLocalesToMarket(wf.locales))
}

/** 社区条目搜索匹配：同时索引英文原名/原简介、当前语言本地化文本与全部 locales 字段。 */
export function communityMatches(
  item: CommunityItem,
  query: string,
  locale: string = currentLocale(),
): boolean {
  const localizedName = communityName(item, locale)
  const localizedDescription = communityDescription(item, locale)
  const localeTexts = item.locales
    ? Object.values(item.locales).flatMap((entry) => [entry.title, entry.description, entry.about])
    : []
  return matchesText(
    [
      localizedName,
      item.name,
      item.handle,
      item.slug,
      localizedDescription,
      item.description,
      ...localeTexts,
      ...(item.tags ?? []),
    ],
    query,
  )
}

/** Whether a publisher is officially verified (D2: verified badge vs community install count). */
export function isVerifiedPublisher(entry: DiscoverEntry): boolean {
  switch (entry.kind) {
    case 'mcp':
      return entry.server.official
    case 'skill':
      return (
        entry.skill.official || entry.skill.trust === 'official' || entry.skill.trust === 'verified'
      )
    case 'community':
      return entry.item.official
    case 'native':
      return entry.plugin.manifest.official
    case 'workflow':
      return kettuPublisher(entry.workflow) !== null
  }
}

/** Readable publisher name: Kettu's official publisher reads "Kettu", community handles read "@handle". */
export function formatPublisherLabel(handle: string, official: boolean): string {
  if (official && (handle === 'kettu-labs' || handle === 'kettu')) return 'Kettu'
  return handle.startsWith('@') ? handle : `@${handle}`
}

/** Whether a DiscoverEntry is unreviewed/community-published (leads its meta line with "Community"). */
export function isCommunityEntry(entry: DiscoverEntry): boolean {
  return !isVerifiedPublisher(entry)
}

/** Clean human-readable publisher label for any DiscoverEntry. */
export function entryPublisherLabel(entry: DiscoverEntry): string {
  switch (entry.kind) {
    case 'mcp':
      return formatCatalogPublisher(entry.server.publisher, entry.server.id)
    case 'skill':
      return formatCatalogPublisher(entry.skill.publisher)
    case 'workflow':
      if (kettuPublisher(entry.workflow)) return 'Kettu'
      if (entry.workflow.origin?.kind === 'community') {
        return formatPublisherLabel(entry.workflow.origin.handle, false)
      }
      return ''
    case 'community':
      return formatPublisherLabel(entry.item.handle, entry.item.official)
    case 'native':
      return formatCatalogPublisher(entry.plugin.manifest.publisher)
  }
}

export type FeaturedWhy =
  | { kind: 'oauth' }
  | { kind: 'mcp-remote' }
  | { kind: 'mcp-local' }
  | { kind: 'workflow'; steps: number; waits: number }
  | { kind: 'plugin-sandbox' }
  | { kind: 'plugin-local' }
  | { kind: 'skill' }
  | { kind: 'theme' }

/** Concise factual highlight shown at the bottom of each Featured card. */
export function entryFeaturedWhy(entry: DiscoverEntry): FeaturedWhy {
  switch (entry.kind) {
    case 'mcp':
      if (oauthFlow(entry.server.spec)) return { kind: 'oauth' }
      return entry.server.spec.type === 'http' ? { kind: 'mcp-remote' } : { kind: 'mcp-local' }
    case 'skill':
      return { kind: 'skill' }
    case 'workflow': {
      const wf = entry.workflow.workflow
      const steps = wf?.steps.length ?? 0
      const waits =
        wf?.steps.filter((s) => s.mode === 'input' || s.mode === 'review' || s.by === 'you')
          .length ?? 0
      return { kind: 'workflow', steps, waits }
    }
    case 'native':
      return { kind: 'plugin-local' }
    case 'community': {
      const item = entry.item
      if (item.kind === 'workflow') {
        return {
          kind: 'workflow',
          steps: item.steps?.length ?? 0,
          waits: item.waits?.length ?? 0,
        }
      }
      if (item.kind === 'agent-plugin' || item.kind === 'plugin') {
        return item.runtimeTier === undefined || item.runtimeTier <= 2
          ? { kind: 'plugin-sandbox' }
          : { kind: 'plugin-local' }
      }
      if (item.kind === 'skill') return { kind: 'skill' }
      if (item.kind === 'theme' || item.kind === 'avatar-pack') return { kind: 'theme' }
      return { kind: 'mcp-remote' }
    }
  }
}

/** Maps a catalog MCP server's section id to one of the Discover use groups. */
function mcpUseGroup(sectionId: string, server: CatalogServer): DiscoverUseGroup | null {
  const text = `${server.id} ${server.title} ${server.description}`.toLowerCase()
  if (/(slack|discord|telegram|feishu|lark|ntfy|pagerduty|bot|alert|webhook|notify)/.test(text)) {
    return 'bots'
  }
  if (sectionId === 'design' || /(figma|canva|framer|sketch|shadcn|storybook|ui\b)/.test(text)) {
    return 'design'
  }
  if (
    sectionId === 'data' ||
    sectionId === 'productivity' ||
    /(notion|pdf|docx|xlsx|pptx|sheet|airtable|postgres|sqlite|mysql|snowflake|bigquery|drive|confluence|docs)/.test(
      text,
    )
  ) {
    return 'documents'
  }
  if (sectionId === 'development') return 'development'
  return 'development'
}

/** Maps a catalog skill to one of the Discover use groups based on its category and metadata. */
function skillUseGroup(skill: CatalogSkill): DiscoverUseGroup {
  const cat = skill.category
  if (cat === 'design' || cat === 'frontend') return 'design'
  if (cat === 'documents' || cat === 'research') return 'documents'
  if (cat === 'automation') return 'bots'
  const text = `${skill.name} ${skill.description}`.toLowerCase()
  if (/(figma|design|shadcn|ui|css|tailwind|frontend|brand)/.test(text)) return 'design'
  if (/(pdf|docx|xlsx|pptx|spreadsheet|document|word|excel|slides|notion|csv)/.test(text)) {
    return 'documents'
  }
  if (/(bot|alert|telegram|discord|feishu|slack|notify|webhook)/.test(text)) return 'bots'
  return 'development'
}

/** Maps a community listing to a Discover use group, or null when uncategorized. */
function communityUseGroup(item: CommunityItem): DiscoverUseGroup | null {
  if (item.kind === 'theme' || item.kind === 'avatar-pack') return 'design'
  const cat = (item.category ?? '').toLowerCase()
  const text =
    `${item.slug} ${item.name} ${item.description} ${(item.tags ?? []).join(' ')}`.toLowerCase()
  if (
    cat === 'communication' ||
    cat === 'bots' ||
    cat === 'messaging' ||
    cat === 'channels' ||
    cat === 'alerts' ||
    /(feishu|lark|telegram|discord|slack|wechat|wecom|dingtalk|whatsapp|ntfy|pushover|bot\b|alert|webhook)/.test(
      text,
    )
  ) {
    return 'bots'
  }
  if (
    cat === 'design' ||
    cat === 'frontend' ||
    cat === 'ui' ||
    /(figma|canva|design|shadcn|ui-design|frontend|theme)/.test(text)
  ) {
    return 'design'
  }
  if (
    cat === 'documents' ||
    cat === 'data' ||
    cat === 'productivity' ||
    cat === 'docs' ||
    /(pdf|docx|xlsx|pptx|spreadsheet|document|notion|airtable|database|sql|data)/.test(text)
  ) {
    return 'documents'
  }
  if (
    cat === 'development' ||
    cat === 'devops' ||
    cat === 'issues' ||
    cat === 'review' ||
    cat === 'security' ||
    cat === 'testing' ||
    item.official
  ) {
    return 'development'
  }
  return null
}

/** Builds a balanced Featured set of up to 3 real entries across MCP, workflows, and plugins. */
function buildFeatured(
  src: DiscoverSources,
  locale: string,
  installedWorkflows: ReadonlyMap<string, WireWorkflowEntry>,
): DiscoverEntry[] {
  const picks: DiscoverEntry[] = []
  const seen = new Set<string>()
  const push = (entry: DiscoverEntry | undefined) => {
    if (!entry || seen.has(entry.key)) return
    seen.add(entry.key)
    picks.push(entry)
  }

  const featuredMcp = (
    src.catalog?.sections.find((s) => s.id === 'featured')?.items ??
    catalogServers(src.catalog).filter((s) => s.official)
  ).map(mcpEntry)

  const allCommunity = (src.communityPages[communityScopeKey({})]?.items ?? []).map((item) =>
    withInstalledWorkflowLocales(item, installedWorkflows.get(item.id)),
  )
  const officialWorkflows = allCommunity
    .filter((i) => i.kind === 'workflow' && i.official)
    .map((item) => communityEntry(item, locale))
  const officialPlugins = [
    ...allCommunity
      .filter((i) => i.kind === 'agent-plugin' && i.official)
      .map((item) => communityEntry(item, locale)),
    ...src.nativePlugins
      .filter((p) => p.manifest.official)
      .map((plugin) => nativePluginEntry(plugin, locale)),
  ]
  const officialSkills = (src.skills?.catalog ?? [])
    .filter((s) => s.official || s.trust === 'official')
    .map(skillEntry)
  const officialThemes = allCommunity
    .filter((i) => i.kind === 'theme' && i.official)
    .map((item) => communityEntry(item, locale))

  // Prefer one MCP server, one Workflow, and one Plugin; fall back across kinds to fill 3 slots.
  const buckets = [featuredMcp, officialWorkflows, officialPlugins, officialSkills, officialThemes]
  const indices = [0, 0, 0, 0, 0]
  while (picks.length < 3) {
    let progressed = false
    for (let b = 0; b < buckets.length && picks.length < 3; b++) {
      const bucket = buckets[b]!
      while (indices[b]! < bucket.length) {
        const candidate = bucket[indices[b]!]!
        indices[b]!++
        if (!seen.has(candidate.key)) {
          push(candidate)
          progressed = true
          break
        }
      }
    }
    if (!progressed) break
  }
  return picks
}

/** Discover > All sections organized by purpose, built purely from real catalog data. */
export function buildDiscoverAllSections(
  src: DiscoverSources,
  locale: string = currentLocale(),
): DiscoverSectionModel[] {
  const installedWorkflows = installedWorkflowByListing(src.workflows)
  const allCommunityPage = src.communityPages[communityScopeKey({})]
  const allCommunityItems = (allCommunityPage?.items ?? []).map((item) =>
    withInstalledWorkflowLocales(item, installedWorkflows.get(item.id)),
  )
  const communityPending =
    !allCommunityPage || (allCommunityPage.at === 0 && allCommunityPage.loading)

  const featured = buildFeatured(src, locale, installedWorkflows)
  const featuredKeys = new Set(featured.map((entry) => entry.key))

  const groups: Record<DiscoverUseGroup, DiscoverEntry[]> = {
    development: [],
    design: [],
    documents: [],
    bots: [],
  }
  const seenInGroup: Record<DiscoverUseGroup, Set<string>> = {
    development: new Set(),
    design: new Set(),
    documents: new Set(),
    bots: new Set(),
  }
  const communityRest: DiscoverEntry[] = []

  const addToGroup = (group: DiscoverUseGroup, entry: DiscoverEntry) => {
    if (seenInGroup[group].has(entry.key)) return
    seenInGroup[group].add(entry.key)
    groups[group].push(entry)
  }

  // MCP servers: preserve section order, skip duplicates already in Featured for variety
  // while keeping total section counts accurate by including non-featured items first.
  const seenMcp = new Set<string>()
  for (const section of src.catalog?.sections ?? []) {
    for (const server of section.items) {
      if (seenMcp.has(server.id)) continue
      seenMcp.add(server.id)
      const entry = mcpEntry(server)
      if (featuredKeys.has(entry.key)) continue
      const group = mcpUseGroup(section.id, server)
      if (group) addToGroup(group, entry)
    }
  }

  // Native plugins on this computer
  for (const plugin of src.nativePlugins) {
    const entry = nativePluginEntry(plugin, locale)
    if (featuredKeys.has(entry.key)) continue
    addToGroup('bots', entry)
  }

  // Community items: official Kettu items enter their use shelf; unreviewed community items
  // stay clearly grouped under "From the community".
  for (const item of allCommunityItems) {
    const entry = communityEntry(item, locale)
    if (featuredKeys.has(entry.key)) continue
    if (!item.official) {
      communityRest.push(entry)
      continue
    }
    const group = communityUseGroup(item)
    if (group) addToGroup(group, entry)
    else communityRest.push(entry)
  }

  // Catalog skills (official first)
  const orderedSkills = [...(src.skills?.catalog ?? [])].sort(
    (a, b) => Number(b.official) - Number(a.official) || a.name.localeCompare(b.name),
  )
  for (const skill of orderedSkills) {
    const entry = skillEntry(skill)
    if (featuredKeys.has(entry.key)) continue
    addToGroup(skillUseGroup(skill), entry)
  }

  const sections: DiscoverSectionModel[] = []

  if (featured.length > 0 || src.catalogPending || src.skillsPending || communityPending) {
    sections.push({
      id: 'featured',
      titleKey: 'redesign.sections.featured',
      subtitleKey: 'redesign.sections.featuredSub',
      entries: featured,
      pending: featured.length === 0 ? 3 : 0,
      previewLimit: 3,
    })
  }

  const meta: Record<
    DiscoverUseGroup,
    { titleKey: string; subtitleKey?: string; preview: number }
  > = {
    development: { titleKey: 'redesign.sections.development', preview: 6 },
    design: { titleKey: 'redesign.sections.design', preview: 6 },
    documents: { titleKey: 'redesign.sections.documents', preview: 6 },
    bots: {
      titleKey: 'redesign.sections.bots',
      preview: 6,
    },
  }

  for (const group of DISCOVER_USE_ORDER) {
    const entries = groups[group]
    if (entries.length === 0) continue
    sections.push({
      id: `use-${group}`,
      titleKey: meta[group].titleKey,
      subtitleKey: meta[group].subtitleKey,
      showCount: true,
      previewLimit: meta[group].preview,
      entries,
      pending: 0,
    })
  }

  if (communityRest.length > 0 || allCommunityPage?.next) {
    sections.push({
      id: 'community-rest',
      titleKey: 'redesign.sections.community',
      subtitleKey: 'redesign.sections.communitySub',
      showCount: false,
      previewLimit: 6,
      entries: communityRest,
      pending: 0,
      hasMorePages: allCommunityPage?.next !== null,
      communityScope: {},
    })
  }

  if (allCommunityPage && allCommunityPage.yours.length > 0) {
    sections.push({
      id: 'yours',
      titleKey: 'sections.yours',
      showCount: true,
      previewLimit: 6,
      entries: allCommunityPage.yours.map((item) =>
        communityEntry(withInstalledWorkflowLocales(item, installedWorkflows.get(item.id)), locale),
      ),
      pending: 0,
    })
  }

  return sections
}

/** Discover > Workflows sections: From Kettu, From the community, plus private Yours if any. */
export function buildWorkflowDiscoverSections(
  src: DiscoverSources,
  locale: string = currentLocale(),
): DiscoverSectionModel[] {
  const scope = { kind: 'workflow' as const }
  const pages = src.communityPages[communityScopeKey(scope)]
  const loading = !pages || (pages.at === 0 && pages.loading)

  const addedCommunity = src.workflows.filter((entry) => workflowGroup(entry) === 'community')
  const installedByListing = installedWorkflowByListing(addedCommunity)

  if (loading && addedCommunity.length === 0) {
    return [
      {
        id: 'wf-kettu',
        titleKey: 'redesign.workflows.fromKettu',
        entries: [],
        pending: 6,
      },
    ]
  }

  const fromKettu: DiscoverEntry[] = []
  const fromCommunity: DiscoverEntry[] = []
  const seenListingIds = new Set<string>()

  for (const rawItem of pages?.items ?? []) {
    if (seenListingIds.has(rawItem.id)) continue
    seenListingIds.add(rawItem.id)
    const item = withInstalledWorkflowLocales(rawItem, installedByListing.get(rawItem.id))
    const entry = communityEntry(item, locale)
    if (item.official) fromKettu.push(entry)
    else fromCommunity.push(entry)
  }

  // Fallback for locally cached community workflows when offline.
  for (const wf of addedCommunity) {
    const lid = wf.origin?.kind === 'community' ? wf.origin.listingId : null
    if (lid && seenListingIds.has(lid)) continue
    const entry = workflowEntry(wf, locale)
    if (kettuPublisher(wf)) fromKettu.push(entry)
    else fromCommunity.push(entry)
  }

  const sections: DiscoverSectionModel[] = []
  if (fromKettu.length > 0) {
    sections.push({
      id: 'wf-kettu',
      titleKey: 'redesign.workflows.fromKettu',
      showCount: true,
      previewLimit: 6,
      entries: fromKettu,
      pending: 0,
    })
  }
  if (fromCommunity.length > 0 || pages?.next) {
    sections.push({
      id: 'wf-community',
      titleKey: 'redesign.workflows.fromCommunity',
      showCount: true,
      previewLimit: 6,
      entries: fromCommunity,
      pending: 0,
      hasMorePages: pages?.next !== null,
      communityScope: scope,
    })
  }
  if (pages && pages.yours.length > 0) {
    sections.push({
      id: 'wf-yours',
      titleKey: 'sections.yours',
      showCount: true,
      previewLimit: 6,
      entries: pages.yours.map((item) =>
        communityEntry(withInstalledWorkflowLocales(item, installedByListing.get(item.id)), locale),
      ),
      pending: 0,
    })
  }
  return sections
}

/** Single-kind Discover views (Plugins, Skills, MCP servers, Themes). */
export function buildKindDiscoverSections(
  src: DiscoverSources,
  kind: Exclude<DiscoverKind, 'all' | 'workflow'>,
  locale: string = currentLocale(),
): DiscoverSectionModel[] {
  if (kind === 'themes') {
    const scope = { kind: 'theme' as const }
    const pages = src.communityPages[communityScopeKey(scope)]
    const loading = !pages || (pages.at === 0 && pages.loading)
    if (loading) {
      return [
        {
          id: 'themes-kettu',
          titleKey: 'redesign.workflows.fromKettu',
          entries: [],
          pending: 6,
        },
      ]
    }
    const official: DiscoverEntry[] = []
    const community: DiscoverEntry[] = []
    for (const item of pages.items) {
      if (item.official) official.push(communityEntry(item, locale))
      else community.push(communityEntry(item, locale))
    }
    const sections: DiscoverSectionModel[] = []
    if (official.length > 0) {
      sections.push({
        id: 'themes-kettu',
        titleKey: 'redesign.workflows.fromKettu',
        showCount: true,
        entries: official,
        pending: 0,
      })
    }
    if (community.length > 0 || pages.next) {
      sections.push({
        id: 'themes-community',
        titleKey: 'redesign.sections.community',
        showCount: true,
        entries: community,
        pending: 0,
        hasMorePages: pages.next !== null,
        communityScope: scope,
      })
    }
    if (pages.yours.length > 0) {
      sections.push({
        id: 'themes-yours',
        titleKey: 'sections.yours',
        showCount: true,
        entries: pages.yours.map((item) => communityEntry(item, locale)),
        pending: 0,
      })
    }
    return sections
  }

  if (kind === 'plugins') {
    const scope = { kind: 'agent-plugin' as const }
    const pages = src.communityPages[communityScopeKey(scope)]
    const nativeEntries = src.nativePlugins.map((plugin) => nativePluginEntry(plugin, locale))
    const loading = !pages || (pages.at === 0 && pages.loading)
    if (loading && nativeEntries.length === 0) {
      return [
        {
          id: 'plugins-kettu',
          titleKey: 'redesign.workflows.fromKettu',
          entries: [],
          pending: 6,
        },
      ]
    }
    const official: DiscoverEntry[] = [...nativeEntries]
    const community: DiscoverEntry[] = []
    for (const item of pages?.items ?? []) {
      if (item.official) official.push(communityEntry(item, locale))
      else community.push(communityEntry(item, locale))
    }
    const sections: DiscoverSectionModel[] = []
    if (official.length > 0) {
      sections.push({
        id: 'plugins-kettu',
        titleKey: 'redesign.workflows.fromKettu',
        showCount: true,
        entries: official,
        pending: 0,
      })
    }
    if (community.length > 0 || pages?.next) {
      sections.push({
        id: 'plugins-community',
        titleKey: 'redesign.sections.community',
        showCount: true,
        entries: community,
        pending: 0,
        hasMorePages: pages?.next !== null,
        communityScope: scope,
      })
    }
    if (pages && pages.yours.length > 0) {
      sections.push({
        id: 'plugins-yours',
        titleKey: 'sections.yours',
        showCount: true,
        entries: pages.yours.map((item) => communityEntry(item, locale)),
        pending: 0,
      })
    }
    return sections
  }

  if (kind === 'skills') {
    const scope = { kind: 'skill' as const }
    const pages = src.communityPages[communityScopeKey(scope)]
    if (!src.skills && src.skillsPending) {
      return [{ id: 'skills-pending', titleKey: 'sections.skills', entries: [], pending: 6 }]
    }
    const catalog = [...(src.skills?.catalog ?? [])].sort(
      (a, b) => Number(b.official) - Number(a.official) || a.name.localeCompare(b.name),
    )
    const sections: DiscoverSectionModel[] = []
    if (catalog.length > 0) {
      sections.push({
        id: 'skills-catalog',
        titleKey: 'sections.skills',
        showCount: true,
        entries: catalog.map(skillEntry),
        pending: 0,
      })
    }
    if (pages && (pages.items.length > 0 || pages.next)) {
      sections.push({
        id: 'skills-community',
        titleKey: 'redesign.sections.community',
        showCount: true,
        entries: pages.items.map((item) => communityEntry(item, locale)),
        pending: 0,
        hasMorePages: pages.next !== null,
        communityScope: scope,
      })
    }
    if (pages && pages.yours.length > 0) {
      sections.push({
        id: 'skills-yours',
        titleKey: 'sections.yours',
        showCount: true,
        entries: pages.yours.map((item) => communityEntry(item, locale)),
        pending: 0,
      })
    }
    return sections
  }

  // MCP servers
  const scope = { kind: 'mcp-server' as const }
  const pages = src.communityPages[communityScopeKey(scope)]
  if (!src.catalog && src.catalogPending) {
    return [{ id: 'mcp-pending', titleKey: 'sections.mcp', entries: [], pending: 6 }]
  }
  const sections: DiscoverSectionModel[] = []
  const servers = catalogServers(src.catalog)
  if (servers.length > 0) {
    sections.push({
      id: 'mcp-catalog',
      titleKey: 'sections.mcp',
      showCount: true,
      entries: servers.map(mcpEntry),
      pending: 0,
    })
  }
  if (pages && (pages.items.length > 0 || pages.next)) {
    sections.push({
      id: 'mcp-community',
      titleKey: 'redesign.sections.community',
      showCount: true,
      entries: pages.items.map((item) => communityEntry(item, locale)),
      pending: 0,
      hasMorePages: pages.next !== null,
      communityScope: scope,
    })
  }
  if (pages && pages.yours.length > 0) {
    sections.push({
      id: 'mcp-yours',
      titleKey: 'sections.yours',
      showCount: true,
      entries: pages.yours.map((item) => communityEntry(item, locale)),
      pending: 0,
    })
  }
  return sections
}

export interface SkillsPageModel {
  entries: DiscoverEntry[]
  scenarioCounts: Record<SkillScenario | 'all', number>
  publishers: { name: string; count: number }[]
  pending: boolean
  hasMorePages: boolean
  communityScope: { kind: 'skill' }
}

/** Builds the Skills kind page data with scenario counts, publisher filter, and sort order. */
export function buildSkillsPageModel(
  src: DiscoverSources,
  opts: { scenario: SkillScenario | 'all'; publisher: string; sort: SkillSort },
  locale: string = currentLocale(),
): SkillsPageModel {
  const scope = { kind: 'skill' as const }
  const pages = src.communityPages[communityScopeKey(scope)]
  const pending = !src.skills && src.skillsPending && (!pages || pages.loading)

  interface RankedSkill {
    entry: DiscoverEntry
    scenario: SkillScenario
    publisher: string
    official: boolean
    verified: boolean
    installs: number
    order: number
  }

  const all: RankedSkill[] = []
  const seen = new Set<string>()
  let idx = 0

  for (const skill of src.skills?.catalog ?? []) {
    const entry = skillEntry(skill)
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    all.push({
      entry,
      scenario: inferSkillScenario(skill),
      publisher: formatCatalogPublisher(skill.publisher),
      official: skill.official || skill.trust === 'official',
      verified: skill.official || skill.trust === 'official' || skill.trust === 'verified',
      installs: 0,
      order: idx++,
    })
  }

  for (const item of pages?.items ?? []) {
    const entry = communityEntry(item, locale)
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    all.push({
      entry,
      scenario: inferSkillScenario({
        name: item.slug,
        description: item.description,
        category: item.category,
        tags: item.tags,
      }),
      publisher: formatPublisherLabel(item.handle, item.official),
      official: item.official,
      verified: item.official,
      installs: item.installs ?? 0,
      order: idx++,
    })
  }

  const pubMap = new Map<string, number>()
  for (const row of all) {
    if (!row.publisher) continue
    pubMap.set(row.publisher, (pubMap.get(row.publisher) ?? 0) + 1)
  }
  const publishers = [...pubMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

  const byPublisher =
    opts.publisher === 'all' ? all : all.filter((row) => row.publisher === opts.publisher)

  const scenarioCounts: Record<SkillScenario | 'all', number> = {
    all: byPublisher.length,
    docs: 0,
    frontend: 0,
    backend: 0,
    mobile: 0,
    dev: 0,
    security: 0,
  }
  for (const row of byPublisher) {
    scenarioCounts[row.scenario]++
  }

  const filtered =
    opts.scenario === 'all'
      ? byPublisher
      : byPublisher.filter((row) => row.scenario === opts.scenario)

  const sorted = [...filtered].sort((a, b) => {
    if (opts.sort === 'az') {
      return a.entry.title.localeCompare(b.entry.title)
    }
    if (opts.sort === 'official') {
      return (
        Number(b.official) - Number(a.official) ||
        Number(b.verified) - Number(a.verified) ||
        a.entry.title.localeCompare(b.entry.title)
      )
    }
    // Popular: official/verified catalog order first, then community installs, then catalog order.
    return (
      Number(b.official) - Number(a.official) ||
      Number(b.verified) - Number(a.verified) ||
      b.installs - a.installs ||
      a.order - b.order
    )
  })

  return {
    entries: sorted.map((row) => row.entry),
    scenarioCounts,
    publishers,
    pending,
    hasMorePages: pages?.next !== null && Boolean(pages),
    communityScope: scope,
  }
}

export interface SearchBuckets {
  byKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  remainingByKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  bestMatches: DiscoverEntry[]
  all: DiscoverEntry[]
  counts: Record<DiscoverKind, number>
  hasUnreviewedRegistryMcp: boolean
  pending: boolean
}

function entryScore(entry: DiscoverEntry, query: string, locale: string): number {
  const description = entryDescription(entry, locale)
  const publisher = entryPublisherLabel(entry)
  const official = isVerifiedPublisher(entry)
  switch (entry.kind) {
    case 'mcp':
      return scoreSearchCandidate(
        {
          title: entry.title,
          slug: entry.server.id,
          publisher,
          description,
          official,
        },
        query,
      )
    case 'skill':
      return scoreSearchCandidate(
        {
          title: entry.title,
          slug: entry.skill.name,
          publisher,
          description,
          official,
        },
        query,
      )
    case 'workflow':
      return scoreSearchCandidate(
        {
          title: entry.title,
          slug: entry.workflow.id,
          publisher,
          description,
          official,
        },
        query,
      )
    case 'community':
      return scoreSearchCandidate(
        {
          title: entry.title,
          slug: entry.item.slug,
          publisher,
          description,
          tags: entry.item.tags,
          official,
        },
        query,
      )
    case 'native':
      return scoreSearchCandidate(
        {
          title: entry.title,
          slug: entry.plugin.manifest.name,
          publisher,
          description,
          official,
        },
        query,
      )
  }
}

function rankEntries(
  entries: DiscoverEntry[],
  query: string,
  locale: string,
): { list: DiscoverEntry[]; scores: Map<string, number> } {
  const scores = new Map<string, number>()
  for (const entry of entries) {
    scores.set(entry.key, entryScore(entry, query, locale))
  }
  const list = [...entries].sort((a, b) => {
    const diff = (scores.get(b.key) ?? 0) - (scores.get(a.key) ?? 0)
    if (diff !== 0) return diff
    const verDiff = Number(isVerifiedPublisher(b)) - Number(isVerifiedPublisher(a))
    if (verDiff !== 0) return verDiff
    return a.title.localeCompare(b.title)
  })
  return { list, scores }
}

/** Collects relevance-ranked search matches across all kinds plus top 3 Best matches. */
export function buildSearchBuckets(
  src: DiscoverSources,
  query: string,
  registry: string | null,
  locale: string = currentLocale(),
): SearchBuckets {
  const installedWorkflows = installedWorkflowByListing(src.workflows)
  const enrich = (item: CommunityItem) =>
    withInstalledWorkflowLocales(item, installedWorkflows.get(item.id))
  const allCommunitySearch = src.communityPages[communityScopeKey({ q: query.slice(0, 100) })]
  const allCommunityItems = allCommunitySearch
    ? [...allCommunitySearch.yours, ...allCommunitySearch.items].map(enrich)
    : (src.communityPages[communityScopeKey({})]?.items ?? [])
        .map(enrich)
        .filter((item) => communityMatches(item, query, locale))

  const seenPlugin = new Set<string>()
  const rawPlugins: DiscoverEntry[] = []
  for (const plugin of src.nativePlugins) {
    const text = nativePluginLocaleText(plugin.manifest, locale)
    if (
      matchesText(
        [plugin.manifest.name, text.title, text.description, plugin.manifest.publisher],
        query,
      )
    ) {
      const entry = nativePluginEntry(plugin, locale)
      seenPlugin.add(entry.key)
      rawPlugins.push(entry)
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'agent-plugin') continue
    const entry = communityEntry(item, locale)
    if (!seenPlugin.has(entry.key)) {
      seenPlugin.add(entry.key)
      rawPlugins.push(entry)
    }
  }

  const seenSkill = new Set<string>()
  const rawSkills: DiscoverEntry[] = []
  for (const skill of src.skills?.catalog ?? []) {
    if (skillMatches(skill, query)) {
      const entry = skillEntry(skill)
      seenSkill.add(entry.key)
      rawSkills.push(entry)
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'skill') continue
    const entry = communityEntry(item, locale)
    if (!seenSkill.has(entry.key)) {
      seenSkill.add(entry.key)
      rawSkills.push(entry)
    }
  }

  const seenMcp = new Set<string>()
  const rawMcp: DiscoverEntry[] = []
  for (const server of catalogServers(src.catalog)) {
    if (matchesQuery(fromCatalog(server), query)) {
      seenMcp.add(server.id)
      rawMcp.push(mcpEntry(server))
    }
  }
  if (registry !== null) {
    const search = src.search?.query === registry ? src.search : null
    const remoteItems = search?.result?.items ?? search?.previousResult?.items ?? []
    for (const server of remoteItems) {
      if (!seenMcp.has(server.id)) {
        seenMcp.add(server.id)
        rawMcp.push(mcpEntry(server))
      }
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'mcp-server') continue
    const entry = communityEntry(item, locale)
    if (!seenMcp.has(entry.key)) {
      seenMcp.add(entry.key)
      rawMcp.push(entry)
    }
  }

  const seenWorkflow = new Set<string>()
  const rawWorkflow: DiscoverEntry[] = []
  for (const item of allCommunityItems) {
    if (item.kind !== 'workflow') continue
    seenWorkflow.add(item.id)
    rawWorkflow.push(communityEntry(item, locale))
  }
  for (const wf of src.workflows) {
    if (!workflowMatches(wf, query, locale)) continue
    const lid = wf.origin?.kind === 'community' ? wf.origin.listingId : null
    if (lid && seenWorkflow.has(lid)) continue
    rawWorkflow.push(workflowEntry(wf, locale))
  }

  const seenTheme = new Set<string>()
  const rawThemes: DiscoverEntry[] = []
  for (const item of allCommunityItems) {
    if (item.kind !== 'theme') continue
    const entry = communityEntry(item, locale)
    if (!seenTheme.has(entry.key)) {
      seenTheme.add(entry.key)
      rawThemes.push(entry)
    }
  }

  const plugins = rankEntries(rawPlugins, query, locale).list
  const skills = rankEntries(rawSkills, query, locale).list
  const mcp = rankEntries(rawMcp, query, locale).list
  const workflow = rankEntries(rawWorkflow, query, locale).list
  const themes = rankEntries(rawThemes, query, locale).list

  const all = rankEntries(
    [...mcp, ...plugins, ...skills, ...workflow, ...themes],
    query,
    locale,
  ).list
  const bestMatches = all.slice(0, 3)
  const bestKeys = new Set(bestMatches.map((e) => e.key))

  const remainingByKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]> = {
    plugins: plugins.filter((e) => !bestKeys.has(e.key)),
    skills: skills.filter((e) => !bestKeys.has(e.key)),
    mcp: mcp.filter((e) => !bestKeys.has(e.key)),
    workflow: workflow.filter((e) => !bestKeys.has(e.key)),
    themes: themes.filter((e) => !bestKeys.has(e.key)),
  }

  const hasUnreviewedRegistryMcp = mcp.some((e) => e.kind === 'mcp' && !e.server.official)

  const pending =
    Boolean(src.search?.query === registry && src.search.loading && all.length === 0) ||
    Boolean(allCommunitySearch?.loading && allCommunitySearch.at === 0 && all.length === 0)

  return {
    byKind: { plugins, skills, mcp, workflow, themes },
    remainingByKind,
    bestMatches,
    all,
    counts: {
      all: all.length,
      plugins: plugins.length,
      skills: skills.length,
      mcp: mcp.length,
      workflow: workflow.length,
      themes: themes.length,
    },
    hasUnreviewedRegistryMcp,
    pending,
  }
}

/** Description text of any DiscoverEntry, localized when applicable. */
export function entryDescription(
  entry: DiscoverEntry,
  locale: string = currentLocale(),
): string | null {
  switch (entry.kind) {
    case 'mcp':
      return entry.server.description || null
    case 'skill':
      return entry.skill.description || null
    case 'workflow':
      return entry.workflow.workflow
        ? workflowDescription(entry.workflow, locale)
        : (entry.workflow.problems[0]?.message ?? null)
    case 'community':
      return communityDescription(entry.item, locale)
    case 'native': {
      const text = nativePluginLocaleText(entry.plugin.manifest, locale)
      return text.summary ?? text.description ?? null
    }
  }
}

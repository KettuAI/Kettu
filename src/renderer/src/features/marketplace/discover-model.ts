// Pure catalog shaping for Discover: maps real MCP servers, skills, workflows and plugins
// into use-based sections, Featured picks, Workflows groups and search counts without
// fabricating entries or counts.

import type { CatalogServer, CatalogSkill, MarketCatalog, MarketSkills } from '@shared/marketplace'
import {
  communityDescription,
  communityName,
  kettuId,
  mergeCommunityLocales,
  workflowLocalesToMarket,
  type CommunityItem,
} from '@shared/market-community'
import { thingKey } from '@shared/marketplace-computers'
import type { MarketDirectorySort, PublishableKind } from '@shared/market-publish'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import type { WireWorkflowEntry } from '@shared/workflow'
import { currentLocale } from '@renderer/lib/i18n'
import { displayTitle } from '@shared/marketplace'
import {
  MCP_CATEGORY_ORDER,
  SKILL_SCENARIO_ORDER,
  communityPaginationMeta,
  communitySortFor,
  compareByRecent,
  countRecentReadyEntries,
  formatCatalogPublisher,
  inferMcpCategory,
  inferSkillScenario,
  parseUpdatedTimestamp,
  scoreSearchCandidate,
  splitHighlightSegments,
  type CatalogSort,
  type HighlightSegment,
  type McpCategory,
  type SkillScenario,
  type SkillSort,
  type ThemeModeFilter,
} from '@shared/marketplace-discover'
import type { CommunityPages, MarketSearchState } from '@renderer/stores/marketplace'
import { SEARCH_MAX, communityScopeKey } from '@renderer/stores/marketplace'
import { pluginListingKey, workflowListingKey } from './computer-things'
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
  MCP_CATEGORY_ORDER,
  SKILL_SCENARIO_ORDER,
  formatCatalogPublisher,
  inferMcpCategory,
  inferSkillScenario,
  splitHighlightSegments,
  type CatalogSort,
  type HighlightSegment,
  type McpCategory,
  type SkillScenario,
  type SkillSort,
  type ThemeModeFilter,
}

export type DiscoverKind = 'all' | 'plugins' | 'skills' | 'mcp' | 'workflow' | 'cards' | 'themes'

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
  /** True while Kettu's public Marketplace catalog is off in Local mode. */
  catalogOff?: boolean
  /** The listings a person picked for Featured, in order; absent or empty when nobody did. */
  featuredPicks?: readonly CommunityItem[]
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
    kind?: PublishableKind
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

// The lists are built again whenever one repository of the catalog arrives.
const skillFacts = new WeakMap<CatalogSkill, { entry: DiscoverEntry; scenario: SkillScenario }>()

function factsOfSkill(skill: CatalogSkill): { entry: DiscoverEntry; scenario: SkillScenario } {
  const known = skillFacts.get(skill)
  if (known) return known
  const scenario = inferSkillScenario(skill)
  const entry: DiscoverEntry = {
    kind: 'skill',
    key: itemKey({ kind: 'skill', id: skill.id }),
    title: displayTitle(skill.name),
    subject: skillSubject(skill.name, scenario),
    skill,
  }
  const facts = { entry, scenario }
  skillFacts.set(skill, facts)
  return facts
}

export const skillEntry = (skill: CatalogSkill): DiscoverEntry => factsOfSkill(skill).entry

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

/** A workflow listing with the text its installed file gives, for its name in lists and search. */
function withInstalledWorkflowLocales(
  item: CommunityItem,
  installed: WireWorkflowEntry | undefined,
): CommunityItem {
  const wf = item.kind === 'workflow' && !installed?.edited ? installed?.workflow : null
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

/** Readable publisher name: Kettu's verified publisher reads "Kettu", community handles read "@handle". */
export function formatPublisherLabel(handle: string, official: boolean): string {
  if (official && (handle === 'kettu-labs' || handle === 'kettu')) return 'Kettu'
  return handle.startsWith('@') ? handle : `@${handle}`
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
      if (item.kind === 'theme' || item.kind === 'avatar-pack' || item.kind === 'card') {
        return { kind: 'theme' }
      }
      return { kind: 'mcp-remote' }
    }
  }
}

/** Maps a catalog MCP server's section id to one of the Discover use groups. */
function mcpUseGroup(sectionId: string, server: CatalogServer): DiscoverUseGroup | null {
  if (sectionId === 'cloud' || sectionId === 'search') return 'development'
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

/** Maps any Marketplace listing to one of the Discover use groups (official and community mixed). */
function communityUseGroup(item: CommunityItem): DiscoverUseGroup {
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
    /(feishu|lark|telegram|discord|slack|wechat|wecom|dingtalk|whatsapp|ntfy|pushover|bot\b|alert|webhook|pulse)/.test(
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
  return 'development'
}

function byPopularity(a: CommunityItem, b: CommunityItem): number {
  return (b.installs ?? 0) - (a.installs ?? 0) || a.name.localeCompare(b.name)
}

/**
 * Featured: only what a person at Kettu picked, in their order. Nothing is filled in by
 * popularity or kind, so with no picks the section is hidden.
 */
function buildFeatured(
  src: DiscoverSources,
  locale: string,
  installedWorkflows: ReadonlyMap<string, WireWorkflowEntry>,
): DiscoverEntry[] {
  return (src.featuredPicks ?? [])
    .map((item) => withInstalledWorkflowLocales(item, installedWorkflows.get(item.id)))
    .map((item) => communityEntry(item, locale))
}

function interleaveBuckets(buckets: readonly DiscoverEntry[][]): DiscoverEntry[] {
  const out: DiscoverEntry[] = []
  const indices = buckets.map(() => 0)
  let remaining = true
  while (remaining) {
    remaining = false
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i]!
      const idx = indices[i]!
      if (idx < bucket.length) {
        out.push(bucket[idx]!)
        indices[i] = idx + 1
        remaining = true
      }
    }
  }
  return out
}

/** Discover home sections organized by purpose, mixing verified and community items in every shelf. */
export function buildDiscoverAllSections(
  src: DiscoverSources,
  locale: string = currentLocale(),
  options?: { omitFeatured?: boolean },
): DiscoverSectionModel[] {
  const omitFeatured = options?.omitFeatured === true || src.catalogOff === true
  const installedWorkflows = installedWorkflowByListing(src.workflows)
  const allCommunityPage = src.catalogOff ? undefined : src.communityPages[communityScopeKey({})]
  const allCommunityItems = (allCommunityPage?.items ?? [])
    .filter((item) => item.kind !== 'plugin' && item.kind !== 'avatar-pack' && item.kind !== 'card')
    .map((item) => withInstalledWorkflowLocales(item, installedWorkflows.get(item.id)))
  const featured = omitFeatured ? [] : buildFeatured(src, locale, installedWorkflows)
  const featuredKeys = new Set(featured.map((entry) => entry.key))

  interface GroupBuckets {
    mcp: DiscoverEntry[]
    marketplace: DiscoverEntry[]
    skills: DiscoverEntry[]
  }
  const makeBuckets = (): GroupBuckets => ({ mcp: [], marketplace: [], skills: [] })
  const bucketsByGroup: Record<DiscoverUseGroup, GroupBuckets> = {
    development: makeBuckets(),
    design: makeBuckets(),
    documents: makeBuckets(),
    bots: makeBuckets(),
  }
  const seenInGroup: Record<DiscoverUseGroup, Set<string>> = {
    development: new Set(),
    design: new Set(),
    documents: new Set(),
    bots: new Set(),
  }

  const addToGroup = (group: DiscoverUseGroup, lane: keyof GroupBuckets, entry: DiscoverEntry) => {
    if (seenInGroup[group].has(entry.key)) return
    seenInGroup[group].add(entry.key)
    bucketsByGroup[group][lane].push(entry)
  }

  // Catalog MCP servers
  const seenMcp = new Set<string>()
  for (const section of src.catalog?.sections ?? []) {
    for (const server of section.items) {
      if (seenMcp.has(server.id)) continue
      seenMcp.add(server.id)
      const entry = mcpEntry(server)
      if (featuredKeys.has(entry.key)) continue
      const group = mcpUseGroup(section.id, server)
      if (group) addToGroup(group, 'mcp', entry)
    }
  }

  // Native plugins on this computer
  for (const plugin of src.nativePlugins) {
    const entry = nativePluginEntry(plugin, locale)
    if (featuredKeys.has(entry.key)) continue
    addToGroup('bots', 'marketplace', entry)
  }

  // Marketplace items: verified and community share every use shelf by popularity
  for (const item of [...allCommunityItems].sort(byPopularity)) {
    const entry = communityEntry(item, locale)
    if (featuredKeys.has(entry.key)) continue
    const group = communityUseGroup(item)
    const lane: keyof GroupBuckets =
      item.kind === 'mcp-server' ? 'mcp' : item.kind === 'skill' ? 'skills' : 'marketplace'
    addToGroup(group, lane, entry)
  }

  // Catalog skills (preserving repository catalog order, without official-vs-community splitting)
  for (const skill of src.skills?.catalog ?? []) {
    const entry = skillEntry(skill)
    if (featuredKeys.has(entry.key)) continue
    addToGroup(skillUseGroup(skill), 'skills', entry)
  }

  const sections: DiscoverSectionModel[] = []

  if (!omitFeatured && featured.length > 0) {
    sections.push({
      id: 'featured',
      titleKey: 'redesign.sections.featured',
      subtitleKey: 'redesign.sections.featuredSub',
      entries: featured,
      pending: 0,
      previewLimit: 3,
    })
  }

  const meta: Record<DiscoverUseGroup, { titleKey: string; preview: number }> = {
    development: { titleKey: 'redesign.sections.development', preview: 6 },
    design: { titleKey: 'redesign.sections.design', preview: 6 },
    documents: { titleKey: 'redesign.sections.documents', preview: 6 },
    bots: { titleKey: 'redesign.sections.bots', preview: 6 },
  }

  for (const group of DISCOVER_USE_ORDER) {
    const b = bucketsByGroup[group]
    const orderedLanes =
      group === 'bots'
        ? [b.marketplace, b.mcp, b.skills]
        : group === 'design' || group === 'documents'
          ? [b.mcp, b.skills, b.marketplace]
          : [b.mcp, b.marketplace, b.skills]
    const entries = interleaveBuckets(orderedLanes)
    if (entries.length === 0) continue
    sections.push({
      id: `use-${group}`,
      titleKey: meta[group].titleKey,
      showCount: true,
      previewLimit: meta[group].preview,
      entries,
      pending: 0,
      hasMorePages:
        group === 'development' && allCommunityPage?.next !== null && Boolean(allCommunityPage),
      communityScope: group === 'development' ? {} : undefined,
    })
  }

  return sections
}

export interface KindPaginationMeta {
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  /** Next server cursor when more pages remain; changes whenever a cursor page advances. */
  nextCursor: string | null
  /** True when client-side filtering or A-Z sorting requires buffering all cursor pages before slicing. */
  needsFullBuffer: boolean
  /** Finalized prefix count when sorting by `'recent'` across server pages + local entries. */
  readyCount?: number
  loadingMore: boolean
  moreError: string | null
  localCount: number
  loadedCommunityCount: number
}

const communityTotalOf = communityPaginationMeta

function oldestServerTimestamp(items: readonly CommunityItem[] | undefined): number | null {
  let oldest: number | null = null
  for (const item of items ?? []) {
    const ts = parseUpdatedTimestamp(item.updatedAt)
    if (ts !== null && (oldest === null || ts < oldest)) oldest = ts
  }
  return oldest
}

export interface McpPageModel extends KindPaginationMeta {
  entries: DiscoverEntry[]
  categoryCounts: Record<McpCategory | 'all', number>
  pending: boolean
  communityScope: { kind: 'mcp-server'; sort?: MarketDirectorySort }
}

/** Builds the MCP servers kind page: one unified list with use-category counts and Sort. */
export function buildMcpPageModel(
  src: DiscoverSources,
  opts: { category: McpCategory | 'all'; sort: CatalogSort },
  locale: string = currentLocale(),
): McpPageModel {
  const serverSort = communitySortFor(opts.sort)
  const scope: { kind: 'mcp-server'; sort?: MarketDirectorySort } = serverSort
    ? { kind: 'mcp-server', sort: serverSort }
    : { kind: 'mcp-server' }
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const comm = communityTotalOf(pages)
  const pending = !src.catalog && src.catalogPending && (src.catalogOff || !pages || pages.loading)

  interface RankedMcp {
    entry: DiscoverEntry
    title: string
    updatedAt: number | null
    category: McpCategory
    order: number
  }

  const all: RankedMcp[] = []
  const seen = new Set<string>()
  let idx = 0

  // Featured servers are listed first, each under the use its own section names.
  const sectionOf = new Map(
    (src.catalog?.sections ?? [])
      .filter((section) => section.id !== 'featured')
      .flatMap((section) => section.items.map((server) => [server.id, section.id] as const)),
  )

  for (const section of src.catalog?.sections ?? []) {
    for (const server of section.items) {
      if (seen.has(server.id)) continue
      seen.add(server.id)
      const entry = mcpEntry(server)
      all.push({
        entry,
        title: entry.title,
        updatedAt: parseUpdatedTimestamp(server.updated),
        category: inferMcpCategory({
          id: server.id,
          title: server.title,
          description: server.description,
          sectionId: sectionOf.get(server.id) ?? section.id,
        }),
        order: idx++,
      })
    }
  }

  const catalogCount = all.length

  for (const item of pages?.items ?? []) {
    const entry = communityEntry(item, locale)
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    all.push({
      entry,
      title: entry.title,
      updatedAt: parseUpdatedTimestamp(item.updatedAt),
      category: inferMcpCategory({
        id: item.slug,
        title: entry.title,
        description: item.description,
        category: item.category,
        tags: item.tags,
      }),
      order: idx++,
    })
  }

  const allTotal = Math.max(all.length, catalogCount + comm.count)
  const categoryCounts: Record<McpCategory | 'all', number> = {
    all: allTotal,
    development: 0,
    cloud: 0,
    data: 0,
    search: 0,
    productivity: 0,
    design: 0,
    bots: 0,
  }
  for (const row of all) {
    categoryCounts[row.category]++
  }

  const filtered =
    opts.category === 'all' ? all : all.filter((row) => row.category === opts.category)

  const sorted = [...filtered].sort((a, b) => {
    if (opts.sort === 'az') return a.title.localeCompare(b.title)
    if (opts.sort === 'recent') return compareByRecent(a, b)
    return a.order - b.order
  })

  const readyCount =
    opts.sort === 'recent' && opts.category === 'all'
      ? countRecentReadyEntries(sorted, oldestServerTimestamp(pages?.items), comm.hasMorePages)
      : undefined

  return {
    entries: sorted.map((row) => row.entry),
    categoryCounts,
    pending,
    totalCount: opts.category === 'all' ? allTotal : filtered.length,
    totalIsOpen: opts.category === 'all' ? comm.isOpen : comm.hasMorePages,
    hasMorePages: comm.hasMorePages,
    nextCursor: comm.nextCursor,
    needsFullBuffer: opts.category !== 'all' || opts.sort === 'az',
    readyCount,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    localCount: catalogCount,
    loadedCommunityCount: comm.loaded,
    communityScope: scope,
  }
}

export interface SimpleKindPageModel extends KindPaginationMeta {
  entries: DiscoverEntry[]
  pending: boolean
  communityScope: { kind: 'agent-plugin' | 'workflow'; sort?: MarketDirectorySort }
}

/** Builds the Plugins kind page: one unified list mixing native and marketplace plugins. */
export function buildPluginsPageModel(
  src: DiscoverSources,
  opts: { sort: CatalogSort },
  locale: string = currentLocale(),
): SimpleKindPageModel {
  const serverSort = communitySortFor(opts.sort)
  const scope: { kind: 'agent-plugin'; sort?: MarketDirectorySort } = serverSort
    ? { kind: 'agent-plugin', sort: serverSort }
    : { kind: 'agent-plugin' }
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const comm = communityTotalOf(pages)
  const nativeEntries = src.nativePlugins.map((plugin) => nativePluginEntry(plugin, locale))
  const pending =
    !src.catalogOff && (!pages || (pages.at === 0 && pages.loading)) && nativeEntries.length === 0

  interface RankedItem {
    entry: DiscoverEntry
    title: string
    updatedAt: number | null
    order: number
  }
  const all: RankedItem[] = []
  let idx = 0
  for (const entry of nativeEntries) {
    all.push({ entry, title: entry.title, updatedAt: null, order: idx++ })
  }
  for (const item of pages?.items ?? []) {
    const entry = communityEntry(item, locale)
    all.push({
      entry,
      title: entry.title,
      updatedAt: parseUpdatedTimestamp(item.updatedAt),
      order: idx++,
    })
  }

  // Keep server cursor order in Popular view so later cursor pages append cleanly without reshuffling viewed pages.
  const sorted = [...all].sort((a, b) => {
    if (opts.sort === 'az') return a.title.localeCompare(b.title)
    if (opts.sort === 'recent') return compareByRecent(a, b)
    return a.order - b.order
  })

  const readyCount =
    opts.sort === 'recent'
      ? countRecentReadyEntries(sorted, oldestServerTimestamp(pages?.items), comm.hasMorePages)
      : undefined

  return {
    entries: sorted.map((row) => row.entry),
    pending,
    totalCount: Math.max(all.length, nativeEntries.length + comm.count),
    totalIsOpen: comm.isOpen,
    hasMorePages: comm.hasMorePages,
    nextCursor: comm.nextCursor,
    needsFullBuffer: opts.sort === 'az',
    readyCount,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    localCount: nativeEntries.length,
    loadedCommunityCount: comm.loaded,
    communityScope: scope,
  }
}

/** Builds the Workflows kind page: one unified list mixing all verified and community workflows. */
export function buildWorkflowsPageModel(
  src: DiscoverSources,
  opts: { sort: CatalogSort },
  locale: string = currentLocale(),
): SimpleKindPageModel {
  const serverSort = communitySortFor(opts.sort)
  const scope: { kind: 'workflow'; sort?: MarketDirectorySort } = serverSort
    ? { kind: 'workflow', sort: serverSort }
    : { kind: 'workflow' }
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const comm = communityTotalOf(pages)
  const addedCommunity = src.workflows.filter((entry) => workflowGroup(entry) === 'community')
  const installedByListing = installedWorkflowByListing(addedCommunity)
  const pending =
    !src.catalogOff && (!pages || (pages.at === 0 && pages.loading)) && addedCommunity.length === 0

  interface RankedItem {
    entry: DiscoverEntry
    title: string
    updatedAt: number | null
    order: number
  }
  const all: RankedItem[] = []
  const seenListingIds = new Set<string>()
  let idx = 0

  for (const rawItem of pages?.items ?? []) {
    if (seenListingIds.has(rawItem.id)) continue
    seenListingIds.add(rawItem.id)
    const item = withInstalledWorkflowLocales(rawItem, installedByListing.get(rawItem.id))
    const entry = communityEntry(item, locale)
    all.push({
      entry,
      title: entry.title,
      updatedAt: parseUpdatedTimestamp(rawItem.updatedAt),
      order: idx++,
    })
  }

  let extraLocalCount = 0
  for (const wf of addedCommunity) {
    const lid = wf.origin?.kind === 'community' ? wf.origin.listingId : null
    if (lid && seenListingIds.has(lid)) continue
    extraLocalCount++
    const entry = workflowEntry(wf, locale)
    all.push({ entry, title: entry.title, updatedAt: null, order: idx++ })
  }

  const sorted = [...all].sort((a, b) => {
    if (opts.sort === 'az') return a.title.localeCompare(b.title)
    if (opts.sort === 'recent') return compareByRecent(a, b)
    return a.order - b.order
  })

  const readyCount =
    opts.sort === 'recent'
      ? countRecentReadyEntries(sorted, oldestServerTimestamp(pages?.items), comm.hasMorePages)
      : undefined

  return {
    entries: sorted.map((row) => row.entry),
    pending,
    totalCount: Math.max(all.length, comm.count),
    totalIsOpen: comm.isOpen,
    hasMorePages: comm.hasMorePages,
    nextCursor: comm.nextCursor,
    needsFullBuffer: opts.sort === 'az',
    readyCount,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    localCount: extraLocalCount,
    loadedCommunityCount: comm.loaded,
    communityScope: scope,
  }
}

export type ThemeGalleryEntry =
  | { kind: 'builtin'; key: string; name: string; modes: readonly ('light' | 'dark')[] }
  | {
      kind: 'marketplace'
      key: string
      name: string
      item: CommunityItem
      modes: readonly ('light' | 'dark')[]
    }

export interface ThemesGalleryModel extends KindPaginationMeta {
  entries: ThemeGalleryEntry[]
  modeCounts: Record<ThemeModeFilter, number>
  pending: boolean
  communityScope: { kind: 'theme'; sort?: MarketDirectorySort }
}

function themeEntryModeBucket(modes: readonly ('light' | 'dark')[]): 'both' | 'light' | 'dark' {
  const hasLight = modes.includes('light')
  const hasDark = modes.includes('dark')
  if (hasLight && hasDark) return 'both'
  if (hasDark) return 'dark'
  return 'light'
}

/** Builds the Appearance > Themes gallery model (built-in Kettu + all marketplace themes mixed). */
export function buildThemesGalleryModel(
  src: DiscoverSources,
  opts: { mode: ThemeModeFilter; sort: CatalogSort; includeBuiltIn: boolean },
  locale: string = currentLocale(),
): ThemesGalleryModel {
  const serverSort = communitySortFor(opts.sort)
  const scope: { kind: 'theme'; sort?: MarketDirectorySort } = serverSort
    ? { kind: 'theme', sort: serverSort }
    : { kind: 'theme' }
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const comm = communityTotalOf(pages)
  const pending = !src.catalogOff && (!pages || (pages.at === 0 && pages.loading))

  interface RankedTheme {
    entry: ThemeGalleryEntry
    title: string
    updatedAt: number | null
    bucket: 'both' | 'light' | 'dark'
    builtIn: boolean
    order: number
  }

  const all: RankedTheme[] = []
  let idx = 0

  if (opts.includeBuiltIn) {
    all.push({
      entry: { kind: 'builtin', key: 'theme:kettu', name: 'Kettu', modes: ['light', 'dark'] },
      title: 'Kettu',
      updatedAt: null,
      bucket: 'both',
      builtIn: true,
      order: idx++,
    })
  }

  const builtInCount = opts.includeBuiltIn ? 1 : 0

  for (const item of pages?.items ?? []) {
    const rawModes = item.theme?.modes
    const modes: readonly ('light' | 'dark')[] =
      rawModes && rawModes.length > 0 ? rawModes : ['light', 'dark']
    const name = communityName(item, locale)
    all.push({
      entry: {
        kind: 'marketplace',
        key: itemKey({ kind: 'community', id: item.id }),
        name,
        item,
        modes,
      },
      title: name,
      updatedAt: parseUpdatedTimestamp(item.updatedAt),
      bucket: themeEntryModeBucket(modes),
      builtIn: false,
      order: idx++,
    })
  }

  const allTotal = Math.max(all.length, builtInCount + comm.count)
  const modeCounts: Record<ThemeModeFilter, number> = {
    all: allTotal,
    both: 0,
    light: 0,
    dark: 0,
  }
  for (const row of all) {
    modeCounts[row.bucket]++
  }

  const filtered = opts.mode === 'all' ? all : all.filter((row) => row.bucket === opts.mode)

  const sorted = [...filtered].sort((a, b) => {
    if (opts.sort === 'az') return a.title.localeCompare(b.title)
    if (opts.sort === 'recent') return compareByRecent(a, b)
    return Number(b.builtIn) - Number(a.builtIn) || a.order - b.order
  })

  const readyCount =
    opts.sort === 'recent' && opts.mode === 'all'
      ? countRecentReadyEntries(sorted, oldestServerTimestamp(pages?.items), comm.hasMorePages)
      : undefined

  return {
    entries: sorted.map((row) => row.entry),
    modeCounts,
    pending,
    totalCount: opts.mode === 'all' ? allTotal : filtered.length,
    totalIsOpen: opts.mode === 'all' ? comm.isOpen : comm.hasMorePages,
    hasMorePages: comm.hasMorePages,
    nextCursor: comm.nextCursor,
    needsFullBuffer: opts.mode !== 'all' || opts.sort === 'az',
    readyCount,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    localCount: builtInCount,
    loadedCommunityCount: comm.loaded,
    communityScope: scope,
  }
}

export interface SkillsPageModel extends KindPaginationMeta {
  entries: DiscoverEntry[]
  scenarioCounts: Record<SkillScenario | 'all', number>
  publishers: { name: string; count: number }[]
  pending: boolean
  communityScope: { kind: 'skill'; sort?: MarketDirectorySort }
}

/** Builds the Skills kind page data with scenario counts, publisher filter, and sort order. */
export function buildSkillsPageModel(
  src: DiscoverSources,
  opts: { scenario: SkillScenario | 'all'; publisher: string; sort: SkillSort },
  locale: string = currentLocale(),
): SkillsPageModel {
  const serverSort = communitySortFor(opts.sort)
  const scope: { kind: 'skill'; sort?: MarketDirectorySort } = serverSort
    ? { kind: 'skill', sort: serverSort }
    : { kind: 'skill' }
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const comm = communityTotalOf(pages)
  const pending = !src.skills && src.skillsPending && (src.catalogOff || !pages || pages.loading)

  interface RankedSkill {
    entry: DiscoverEntry
    title: string
    updatedAt: number | null
    scenario: SkillScenario
    publisher: string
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
      title: entry.title,
      updatedAt: null,
      scenario: factsOfSkill(skill).scenario,
      publisher: formatCatalogPublisher(skill.publisher),
      order: idx++,
    })
  }

  const catalogCount = all.length

  for (const item of pages?.items ?? []) {
    const entry = communityEntry(item, locale)
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    all.push({
      entry,
      title: entry.title,
      updatedAt: parseUpdatedTimestamp(item.updatedAt),
      scenario: inferSkillScenario({
        name: item.slug,
        description: item.description,
        category: item.category,
        tags: item.tags,
      }),
      publisher: formatPublisherLabel(item.handle, item.official),
      order: idx++,
    })
  }

  const allTotal = Math.max(all.length, catalogCount + comm.count)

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
    all: opts.publisher === 'all' ? allTotal : byPublisher.length,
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
    if (opts.sort === 'az') return a.title.localeCompare(b.title)
    if (opts.sort === 'recent') return compareByRecent(a, b)
    return a.order - b.order
  })

  const unfiltered = opts.publisher === 'all' && opts.scenario === 'all'
  const readyCount =
    opts.sort === 'recent' && unfiltered
      ? countRecentReadyEntries(sorted, oldestServerTimestamp(pages?.items), comm.hasMorePages)
      : undefined

  return {
    entries: sorted.map((row) => row.entry),
    scenarioCounts,
    publishers,
    pending,
    totalCount: unfiltered ? allTotal : filtered.length,
    totalIsOpen: unfiltered ? comm.isOpen : comm.hasMorePages,
    hasMorePages: comm.hasMorePages,
    nextCursor: comm.nextCursor,
    needsFullBuffer: !unfiltered || opts.sort === 'az',
    readyCount,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    localCount: catalogCount,
    loadedCommunityCount: comm.loaded,
    communityScope: scope,
  }
}

export interface SearchBuckets {
  byKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  remainingByKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  bestMatches: DiscoverEntry[]
  all: DiscoverEntry[]
  counts: Record<DiscoverKind, number>
  pending: boolean
  /** True while the active category-scoped search has not yet settled. */
  scopedPending: boolean
  /** True when the unified community search scope has a next cursor page on the host. */
  hasMorePages: boolean
  /** True while loading the next page of unified community search results. */
  loadingMore: boolean
  /** Error from the last failed next-page unified community search request, if any. */
  moreError: string | null
  /** Community search scope backing unified results, or null when catalog is off / query is empty. */
  communityScope: { q: string } | null
  /** Category-scoped community search scope when searching inside one category. */
  scopedCommunityScope: { kind: PublishableKind; q: string } | null
  /** True when the active category-scoped community search has further server pages. */
  scopedHasMorePages: boolean
  /** True while loading the next page of category-scoped community search results. */
  scopedLoadingMore: boolean
  /** Error from the last failed next-page category-scoped community search request, if any. */
  scopedMoreError: string | null
  /** Whether the MCP Registry's answer is among these: it takes no query under 3 characters. */
  registry: 'searched' | 'short' | 'pending' | 'failed'
  /** Why the Kettu Marketplace's own answer is missing, or null. */
  communityError: string | null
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
          tags: entry.server.keywords,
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

/** Servers by their maker first, by relevance; the others stay in the order they were found in. */
function rankServers(entries: DiscoverEntry[], query: string, locale: string): DiscoverEntry[] {
  const official = entries.filter(isVerifiedPublisher)
  return [
    ...rankEntries(official, query, locale).list,
    ...entries.filter((entry) => !isVerifiedPublisher(entry)),
  ]
}

const discoverKindToPublishKind = (kind: DiscoverKind): PublishableKind | null =>
  kind === 'plugins'
    ? 'agent-plugin'
    : kind === 'skills'
      ? 'skill'
      : kind === 'mcp'
        ? 'mcp-server'
        : kind === 'workflow'
          ? 'workflow'
          : kind === 'cards'
            ? 'card'
            : kind === 'themes'
              ? 'theme'
              : null

/** Collects relevance-ranked search matches across all kinds plus top 3 Best matches. */
export function buildSearchBuckets(
  src: DiscoverSources,
  query: string,
  registry: string | null,
  locale: string = currentLocale(),
  scopedKind: DiscoverKind = 'all',
): SearchBuckets {
  const installedWorkflows = installedWorkflowByListing(src.workflows)
  const enrich = (item: CommunityItem) =>
    withInstalledWorkflowLocales(item, installedWorkflows.get(item.id))
  const communityQuery = query.trim().slice(0, SEARCH_MAX)
  const communityScope = !src.catalogOff && communityQuery ? { q: communityQuery } : null
  const allCommunitySearch = communityScope
    ? src.communityPages[communityScopeKey(communityScope)]
    : undefined
  const comm = communityTotalOf(allCommunitySearch)

  const scopedPublishKind = discoverKindToPublishKind(scopedKind)
  const scopedCommunityScope =
    !src.catalogOff && communityQuery && scopedPublishKind
      ? { kind: scopedPublishKind, q: communityQuery }
      : null
  const scopedCommunitySearch = scopedCommunityScope
    ? src.communityPages[communityScopeKey(scopedCommunityScope)]
    : undefined
  const scopedComm = communityTotalOf(scopedCommunitySearch)

  const communitySeen = new Set<string>()
  const allCommunityItems: CommunityItem[] = []
  const pushCommunity = (item: CommunityItem) => {
    if (communitySeen.has(item.id)) return
    communitySeen.add(item.id)
    allCommunityItems.push(enrich(item))
  }
  if (!src.catalogOff) {
    if (scopedCommunitySearch) {
      for (const item of [...scopedCommunitySearch.yours, ...scopedCommunitySearch.items]) {
        pushCommunity(item)
      }
    }
    if (allCommunitySearch) {
      for (const item of [...allCommunitySearch.yours, ...allCommunitySearch.items]) {
        pushCommunity(item)
      }
    } else if (!scopedCommunitySearch) {
      for (const item of src.communityPages[communityScopeKey({})]?.items ?? []) {
        const enriched = enrich(item)
        if (communityMatches(enriched, query, locale)) pushCommunity(enriched)
      }
    }
  }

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

  const rawCards = allCommunityItems
    .filter((item) => item.kind === 'card')
    .map((item) => communityEntry(item, locale))

  const plugins = rankEntries(rawPlugins, query, locale).list
  const skills = rankEntries(rawSkills, query, locale).list
  const mcp = rankServers(rawMcp, query, locale)
  const workflow = rankEntries(rawWorkflow, query, locale).list
  const cards = rankEntries(rawCards, query, locale).list
  const themes = rankEntries(rawThemes, query, locale).list

  const all = rankEntries(
    [...mcp, ...plugins, ...skills, ...workflow, ...cards, ...themes],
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
    cards: cards.filter((e) => !bestKeys.has(e.key)),
    themes: themes.filter((e) => !bestKeys.has(e.key)),
  }

  const pending =
    Boolean(src.search?.query === registry && src.search.loading && all.length === 0) ||
    Boolean(allCommunitySearch?.loading && allCommunitySearch.at === 0 && all.length === 0) ||
    Boolean(scopedCommunitySearch?.loading && scopedCommunitySearch.at === 0 && all.length === 0)

  const scopedCount =
    scopedKind === 'all'
      ? all.length
      : { plugins, skills, mcp, workflow, cards, themes }[scopedKind].length
  const scopedPending =
    scopedKind === 'all'
      ? pending
      : Boolean(
          scopedKind === 'mcp' &&
          src.search?.query === registry &&
          src.search.loading &&
          scopedCount === 0,
        ) ||
        Boolean(
          scopedCommunitySearch?.loading && scopedCommunitySearch.at === 0 && scopedCount === 0,
        ) ||
        Boolean(
          scopedCommunityScope !== null && scopedCommunitySearch === undefined && scopedCount === 0,
        )

  const registrySearch = src.search?.query === registry ? src.search : null
  const registryState =
    registry === null
      ? 'short'
      : registrySearch?.error || registrySearch?.result?.error
        ? 'failed'
        : registrySearch?.result
          ? 'searched'
          : 'pending'

  return {
    registry: registryState,
    communityError: scopedCommunitySearch?.error ?? allCommunitySearch?.error ?? null,
    byKind: { plugins, skills, mcp, workflow, cards, themes },
    remainingByKind,
    bestMatches,
    all,
    counts: {
      all: all.length,
      plugins: plugins.length,
      skills: skills.length,
      mcp: mcp.length,
      workflow: workflow.length,
      cards: cards.length,
      themes: themes.length,
    },
    pending,
    scopedPending,
    hasMorePages: comm.hasMorePages,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    communityScope,
    scopedCommunityScope,
    scopedHasMorePages: scopedComm.hasMorePages,
    scopedLoadingMore: scopedComm.loadingMore,
    scopedMoreError: scopedComm.moreError,
  }
}

/** Whether a search ended with nothing to show because a place it asks did not answer. */
export function searchFailedEmpty(buckets: SearchBuckets, installed: number): boolean {
  return (
    !buckets.pending &&
    buckets.all.length === 0 &&
    installed === 0 &&
    (buckets.registry === 'failed' || buckets.communityError !== null)
  )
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

/** Stable presence key matching multi-computer installation maps for a DiscoverEntry. */
export function presenceKeyOf(entry: DiscoverEntry): string | null {
  switch (entry.kind) {
    case 'mcp':
      return thingKey('mcp', entry.server.id)
    case 'skill':
      return thingKey('skills', entry.skill.id)
    case 'workflow':
      return entry.workflow.origin?.kind === 'community'
        ? workflowListingKey(entry.workflow.origin.listingId)
        : thingKey('workflows', entry.workflow.id)
    case 'native':
      return thingKey('native', entry.plugin.id)
    case 'community':
      if (entry.item.kind === 'skill') return thingKey('skills', kettuId(entry.item.id))
      if (entry.item.kind === 'mcp-server') return thingKey('mcp', kettuId(entry.item.id))
      if (entry.item.kind === 'agent-plugin' || entry.item.kind === 'plugin') {
        return pluginListingKey(entry.item.id)
      }
      if (entry.item.kind === 'workflow') return workflowListingKey(entry.item.id)
      return null
  }
}

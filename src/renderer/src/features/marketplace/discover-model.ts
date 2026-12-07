// Pure catalog shaping for Discover: maps real MCP servers, skills, workflows and plugins
// into use-based sections, Featured picks, Workflows groups and search counts without
// fabricating entries or counts.

import type { CatalogServer, CatalogSkill, MarketCatalog, MarketSkills } from '@shared/marketplace'
import type { CommunityItem } from '@shared/market-community'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import type { WireWorkflowEntry } from '@shared/workflow'
import { currentLocale } from '@renderer/lib/i18n'
import { displayTitle } from '@shared/marketplace'
import type { CommunityPages, MarketSearchState } from '@renderer/stores/marketplace'
import { communityScopeKey } from '@renderer/stores/marketplace'
import {
  catalogServers,
  fromCatalog,
  itemKey,
  matchesQuery,
  matchesText,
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

export type DiscoverKind = 'all' | 'plugins' | 'skills' | 'mcp' | 'workflow'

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
  communityScope?: { kind?: 'agent-plugin' | 'skill' | 'mcp-server' | 'workflow'; q?: string }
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
  subject: skillSubject(skill.name),
  skill,
})

export const workflowEntry = (workflow: WireWorkflowEntry): DiscoverEntry => ({
  kind: 'workflow',
  key: itemKey({ kind: 'workflow', id: workflow.id }),
  title: workflowName(workflow, currentLocale()),
  subject: workflowSubject(workflow),
  workflow,
})

export const communityEntry = (item: CommunityItem): DiscoverEntry => ({
  kind: 'community',
  key: itemKey({ kind: 'community', id: item.id }),
  title: item.name,
  subject: communitySubject(item),
  item,
})

export const nativePluginEntry = (plugin: NativePluginRecord): DiscoverEntry => {
  const text = nativePluginLocaleText(plugin.manifest, currentLocale())
  return {
    kind: 'native',
    key: nativePluginItemKey(plugin.id),
    title: text.title,
    subject: kettuPluginSubject({ name: plugin.manifest.name }),
    plugin,
  }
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

/** Builds a balanced Featured set of up to 6 real entries across MCP, plugins, skills and workflows. */
function buildFeatured(src: DiscoverSources): DiscoverEntry[] {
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

  const allCommunity = src.communityPages[communityScopeKey({})]?.items ?? []
  const officialPlugins = [
    ...allCommunity.filter((i) => i.kind === 'agent-plugin' && i.official).map(communityEntry),
    ...src.nativePlugins.filter((p) => p.manifest.official).map(nativePluginEntry),
  ]
  const officialWorkflows = allCommunity
    .filter((i) => i.kind === 'workflow' && i.official)
    .map(communityEntry)
  const officialSkills = (src.skills?.catalog ?? [])
    .filter((s) => s.official || s.trust === 'official')
    .map(skillEntry)

  // Interleave real entries from each kind so Featured reflects the whole Marketplace.
  const buckets = [featuredMcp, officialPlugins, officialSkills, officialWorkflows]
  const indices = [0, 0, 0, 0]
  while (picks.length < 6) {
    let progressed = false
    for (let b = 0; b < buckets.length && picks.length < 6; b++) {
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
export function buildDiscoverAllSections(src: DiscoverSources): DiscoverSectionModel[] {
  const allCommunityPage = src.communityPages[communityScopeKey({})]
  const allCommunityItems = allCommunityPage?.items ?? []
  const communityPending =
    !allCommunityPage || (allCommunityPage.at === 0 && allCommunityPage.loading)

  const featured = buildFeatured(src)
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
    const entry = nativePluginEntry(plugin)
    if (featuredKeys.has(entry.key)) continue
    addToGroup('bots', entry)
  }

  // Community items (plugins, workflows, skills, MCP servers)
  for (const item of allCommunityItems) {
    const entry = communityEntry(item)
    if (featuredKeys.has(entry.key)) continue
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
      pending: featured.length === 0 ? 6 : 0,
      previewLimit: 6,
    })
  }

  const meta: Record<
    DiscoverUseGroup,
    { titleKey: string; subtitleKey?: string; preview: number }
  > = {
    development: { titleKey: 'redesign.sections.development', preview: 6 },
    design: { titleKey: 'redesign.sections.design', preview: 3 },
    documents: { titleKey: 'redesign.sections.documents', preview: 3 },
    bots: {
      titleKey: 'redesign.sections.bots',
      subtitleKey: 'redesign.sections.botsSub',
      preview: 3,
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
      showCount: true,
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
      entries: allCommunityPage.yours.map(communityEntry),
      pending: 0,
    })
  }

  return sections
}

/** Discover > Workflows sections: From Kettu, From the community, plus private Yours if any. */
export function buildWorkflowDiscoverSections(src: DiscoverSources): DiscoverSectionModel[] {
  const scope = { kind: 'workflow' as const }
  const pages = src.communityPages[communityScopeKey(scope)]
  const loading = !pages || (pages.at === 0 && pages.loading)

  const addedCommunity = src.workflows.filter((entry) => workflowGroup(entry) === 'community')
  const installedByListing = new Map<string, WireWorkflowEntry>()
  for (const entry of addedCommunity) {
    if (entry.origin?.kind === 'community') {
      installedByListing.set(entry.origin.listingId, entry)
    }
  }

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

  for (const item of pages?.items ?? []) {
    if (seenListingIds.has(item.id)) continue
    seenListingIds.add(item.id)
    const entry = communityEntry(item)
    if (item.official) fromKettu.push(entry)
    else fromCommunity.push(entry)
  }

  // Fallback for locally cached community workflows when offline.
  for (const wf of addedCommunity) {
    const lid = wf.origin?.kind === 'community' ? wf.origin.listingId : null
    if (lid && seenListingIds.has(lid)) continue
    const entry = workflowEntry(wf)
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
      entries: pages.yours.map(communityEntry),
      pending: 0,
    })
  }
  return sections
}

/** Single-kind Discover views (Plugins, Skills, MCP servers). */
export function buildKindDiscoverSections(
  src: DiscoverSources,
  kind: Exclude<DiscoverKind, 'all' | 'workflow'>,
): DiscoverSectionModel[] {
  if (kind === 'plugins') {
    const scope = { kind: 'agent-plugin' as const }
    const pages = src.communityPages[communityScopeKey(scope)]
    const nativeEntries = src.nativePlugins.map(nativePluginEntry)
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
      if (item.official) official.push(communityEntry(item))
      else community.push(communityEntry(item))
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
        entries: pages.yours.map(communityEntry),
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
        entries: pages.items.map(communityEntry),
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
        entries: pages.yours.map(communityEntry),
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
      entries: pages.items.map(communityEntry),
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
      entries: pages.yours.map(communityEntry),
      pending: 0,
    })
  }
  return sections
}

export interface SearchBuckets {
  byKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  all: DiscoverEntry[]
  counts: Record<DiscoverKind, number>
  pending: boolean
}

/** Collects real search matches across all four kinds so kind chips show true counts. */
export function buildSearchBuckets(
  src: DiscoverSources,
  query: string,
  registry: string | null,
): SearchBuckets {
  const locale = currentLocale()
  const allCommunitySearch = src.communityPages[communityScopeKey({ q: query.slice(0, 100) })]
  const allCommunityItems = allCommunitySearch
    ? [...allCommunitySearch.yours, ...allCommunitySearch.items]
    : (src.communityPages[communityScopeKey({})]?.items ?? []).filter((item) =>
        matchesText(
          [item.name, item.handle, item.slug, item.description, ...(item.tags ?? [])],
          query,
        ),
      )

  const seenPlugin = new Set<string>()
  const plugins: DiscoverEntry[] = []
  for (const plugin of src.nativePlugins) {
    const text = nativePluginLocaleText(plugin.manifest, locale)
    if (
      matchesText(
        [plugin.manifest.name, text.title, text.description, plugin.manifest.publisher],
        query,
      )
    ) {
      const entry = nativePluginEntry(plugin)
      seenPlugin.add(entry.key)
      plugins.push(entry)
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'agent-plugin') continue
    const entry = communityEntry(item)
    if (!seenPlugin.has(entry.key)) {
      seenPlugin.add(entry.key)
      plugins.push(entry)
    }
  }

  const seenSkill = new Set<string>()
  const skills: DiscoverEntry[] = []
  for (const skill of src.skills?.catalog ?? []) {
    if (skillMatches(skill, query)) {
      const entry = skillEntry(skill)
      seenSkill.add(entry.key)
      skills.push(entry)
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'skill') continue
    const entry = communityEntry(item)
    if (!seenSkill.has(entry.key)) {
      seenSkill.add(entry.key)
      skills.push(entry)
    }
  }

  const seenMcp = new Set<string>()
  const mcp: DiscoverEntry[] = []
  for (const server of catalogServers(src.catalog)) {
    if (matchesQuery(fromCatalog(server), query)) {
      seenMcp.add(server.id)
      mcp.push(mcpEntry(server))
    }
  }
  if (registry !== null) {
    const search = src.search?.query === registry ? src.search : null
    const remoteItems = search?.result?.items ?? search?.previousResult?.items ?? []
    for (const server of remoteItems) {
      if (!seenMcp.has(server.id)) {
        seenMcp.add(server.id)
        mcp.push(mcpEntry(server))
      }
    }
  }
  for (const item of allCommunityItems) {
    if (item.kind !== 'mcp-server') continue
    const entry = communityEntry(item)
    if (!seenMcp.has(entry.key)) {
      seenMcp.add(entry.key)
      mcp.push(entry)
    }
  }

  const seenWorkflow = new Set<string>()
  const workflow: DiscoverEntry[] = []
  for (const item of allCommunityItems) {
    if (item.kind !== 'workflow') continue
    seenWorkflow.add(item.id)
    workflow.push(communityEntry(item))
  }
  for (const wf of src.workflows) {
    if (!workflowMatches(wf, query, locale)) continue
    const lid = wf.origin?.kind === 'community' ? wf.origin.listingId : null
    if (lid && seenWorkflow.has(lid)) continue
    workflow.push(workflowEntry(wf))
  }

  // Order all matches: verified/official first within each kind, interleaved cleanly
  const all = [...mcp, ...plugins, ...skills, ...workflow].sort(
    (a, b) => Number(isVerifiedPublisher(b)) - Number(isVerifiedPublisher(a)),
  )

  const pending =
    Boolean(src.search?.query === registry && src.search.loading && all.length === 0) ||
    Boolean(allCommunitySearch?.loading && allCommunitySearch.at === 0 && all.length === 0)

  return {
    byKind: { plugins, skills, mcp, workflow },
    all,
    counts: {
      all: all.length,
      plugins: plugins.length,
      skills: skills.length,
      mcp: mcp.length,
      workflow: workflow.length,
    },
    pending,
  }
}

/** Description text of any DiscoverEntry, localized when applicable. */
export function entryDescription(entry: DiscoverEntry): string | null {
  const locale = currentLocale()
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
      return entry.item.description || null
    case 'native': {
      const text = nativePluginLocaleText(entry.plugin.manifest, locale)
      return text.summary ?? text.description ?? null
    }
  }
}

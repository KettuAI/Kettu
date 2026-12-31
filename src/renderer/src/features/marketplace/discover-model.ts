// What the Marketplace lists, whatever it is and wherever it comes from, as entries of one shape,
// and which of them a search matches.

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
import type { MarketAuthor } from '@shared/market-people'
import type { PublishableKind } from '@shared/market-publish'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import type { WireWorkflowEntry } from '@shared/workflow'
import { currentLocale } from '@renderer/lib/i18n'
import { displayTitle } from '@shared/marketplace'
import {
  MCP_CATEGORY_ORDER,
  SKILL_SCENARIO_ORDER,
  communityPaginationMeta,
  formatCatalogPublisher,
  inferMcpCategory,
  inferSkillScenario,
  scoreSearchCandidate,
  splitHighlightSegments,
  type CatalogSort,
  type DiscoverSearchKind,
  type HighlightSegment,
  type McpCategory,
  type SkillScenario,
  type SkillSort,
  type ThemeModeFilter,
} from '@shared/marketplace-discover'
import type { CommunityPages, MarketSearchState } from '@renderer/stores/marketplace'
import { SEARCH_MAX, communityScopeKey } from '@renderer/stores/marketplace'
import { pluginListingKey, workflowListingKey } from './computer-things'
import { CATEGORY_LISTING_KINDS } from './market-kinds'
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

export type DiscoverKind = DiscoverSearchKind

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

/** Listings with the text of a workflow's installed file, which says more languages than its listing. */
export function listedWorkflows(
  src: Pick<DiscoverSources, 'workflows'>,
  items: readonly CommunityItem[],
): CommunityItem[] {
  const installed = installedWorkflowByListing(src.workflows)
  return items.map((item) => withInstalledWorkflowLocales(item, installed.get(item.id)))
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

export interface SearchBuckets {
  byKind: Record<Exclude<DiscoverKind, 'all'>, DiscoverEntry[]>
  all: DiscoverEntry[]
  /** Publishers whose name or handle starts with what was searched for. */
  authors: MarketAuthor[]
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
  /** Category-scoped community search scope (primary) when searching inside one category. */
  scopedCommunityScope: { kind: PublishableKind; q: string } | null
  /** All underlying community search scopes when searching inside a single or aggregated category. */
  scopedCommunityScopes: { kind: PublishableKind; q: string }[]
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

const discoverKindToPublishKinds = (kind: DiscoverKind): readonly PublishableKind[] =>
  kind === 'all' ? [] : CATEGORY_LISTING_KINDS[kind]

/** Everything a search matches, by kind and all together, the most relevant first. */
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
  const comm = communityPaginationMeta(allCommunitySearch)

  const scopedPublishKinds = discoverKindToPublishKinds(scopedKind)
  const scopedCommunityScopes =
    !src.catalogOff && communityQuery
      ? scopedPublishKinds.map((kind) => ({ kind, q: communityQuery }))
      : []
  const scopedCommunityScope = scopedCommunityScopes[0] ?? null
  const scopedCommunityReads = scopedCommunityScopes.map((scope) => {
    const pages = src.communityPages[communityScopeKey(scope)]
    return { scope, pages, meta: communityPaginationMeta(pages) }
  })
  const anyScopedLoaded = scopedCommunityReads.some((read) => read.pages !== undefined)
  const scopedHasMorePages = scopedCommunityReads.some((read) => read.meta.hasMorePages)
  const scopedLoadingMore = scopedCommunityReads.some((read) => read.meta.loadingMore)
  const scopedMoreError =
    scopedCommunityReads.find((read) => read.meta.moreError)?.meta.moreError ?? null

  const communitySeen = new Set<string>()
  const allCommunityItems: CommunityItem[] = []
  const pushCommunity = (item: CommunityItem) => {
    if (communitySeen.has(item.id)) return
    communitySeen.add(item.id)
    allCommunityItems.push(enrich(item))
  }
  if (!src.catalogOff) {
    for (const read of scopedCommunityReads) {
      if (!read.pages) continue
      for (const item of [...read.pages.yours, ...read.pages.items]) {
        pushCommunity(item)
      }
    }
    if (allCommunitySearch) {
      for (const item of [...allCommunitySearch.yours, ...allCommunitySearch.items]) {
        pushCommunity(item)
      }
    } else if (!anyScopedLoaded) {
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
    if (item.kind !== 'theme' && item.kind !== 'avatar-pack' && item.kind !== 'card') continue
    const entry = communityEntry(item, locale)
    if (!seenTheme.has(entry.key)) {
      seenTheme.add(entry.key)
      rawThemes.push(entry)
    }
  }

  const seenTemplate = new Set<string>()
  const rawTemplates: DiscoverEntry[] = []
  for (const item of allCommunityItems) {
    if (item.kind !== 'bot-template' && item.kind !== 'role') continue
    const entry = communityEntry(item, locale)
    if (!seenTemplate.has(entry.key)) {
      seenTemplate.add(entry.key)
      rawTemplates.push(entry)
    }
  }

  const plugins = rankEntries(rawPlugins, query, locale).list
  const skills = rankEntries(rawSkills, query, locale).list
  const mcp = rankServers(rawMcp, query, locale)
  const workflow = rankEntries(rawWorkflow, query, locale).list
  const templates = rankEntries(rawTemplates, query, locale).list
  const themes = rankEntries(rawThemes, query, locale).list

  const all = rankEntries(
    [...mcp, ...plugins, ...skills, ...workflow, ...templates, ...themes],
    query,
    locale,
  ).list
  const scopedInitialLoading = scopedCommunityReads.some(
    ({ pages }) => pages?.loading && pages.at === 0,
  )
  const scopedAnyMissing = scopedCommunityReads.some(({ pages }) => pages === undefined)
  const pending =
    Boolean(src.search?.query === registry && src.search.loading && all.length === 0) ||
    Boolean(allCommunitySearch?.loading && allCommunitySearch.at === 0 && all.length === 0) ||
    Boolean(scopedInitialLoading && all.length === 0)

  const scopedCount =
    scopedKind === 'all'
      ? all.length
      : { plugins, skills, mcp, workflow, templates, themes }[scopedKind].length
  const scopedPending =
    scopedKind === 'all'
      ? pending
      : Boolean(
          scopedKind === 'mcp' &&
          src.search?.query === registry &&
          src.search.loading &&
          scopedCount === 0,
        ) ||
        Boolean(scopedInitialLoading && scopedCount === 0) ||
        Boolean(scopedCommunityScopes.length > 0 && scopedAnyMissing && scopedCount === 0)

  const registrySearch = src.search?.query === registry ? src.search : null
  const registryState =
    registry === null
      ? 'short'
      : registrySearch?.error || registrySearch?.result?.error
        ? 'failed'
        : registrySearch?.result
          ? 'searched'
          : 'pending'

  const scopedError = scopedCommunityReads.find(({ pages }) => pages?.error)?.pages?.error ?? null

  return {
    registry: registryState,
    communityError: scopedError ?? allCommunitySearch?.error ?? null,
    byKind: { plugins, skills, mcp, workflow, templates, themes },
    all,
    authors: allCommunitySearch?.authors ?? [],
    counts: {
      all: all.length,
      plugins: plugins.length,
      skills: skills.length,
      mcp: mcp.length,
      workflow: workflow.length,
      templates: templates.length,
      themes: themes.length,
    },
    pending,
    scopedPending,
    hasMorePages: comm.hasMorePages,
    loadingMore: comm.loadingMore,
    moreError: comm.moreError,
    communityScope,
    scopedCommunityScope,
    scopedCommunityScopes,
    scopedHasMorePages,
    scopedLoadingMore,
    scopedMoreError,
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

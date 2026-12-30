// The lists of the Marketplace's kinds and of its home page: what is in each, by what it can
// be narrowed, and in what order it stands.

import {
  communityPaginationMeta,
  communitySortFor,
  compareByRecent,
  countRankedReadyEntries,
  countRecentReadyEntries,
  inferMcpCategory,
  inferPluginUse,
  inferSkillScenario,
  inferWorkflowUse,
  parseUpdatedTimestamp,
  type CatalogSort,
  type McpCategory,
  type PluginUse,
  type SkillScenario,
  type SortableMarketCategory,
  type WorkflowUse,
} from '@shared/marketplace-discover'
import type { CommunityItem } from '@shared/market-community'
import type { MarketCounts } from '@shared/market-people'
import type { PublishableKind } from '@shared/market-publish'
import type { CatalogServer } from '@shared/marketplace'
import { currentLocale } from '@renderer/lib/i18n'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'
import {
  communityEntry,
  entryPublisherLabel,
  listedWorkflows,
  mcpEntry,
  nativePluginEntry,
  skillEntry,
  workflowEntry,
  type DiscoverEntry,
  type DiscoverSources,
} from './discover-model'
import type { ScopeFetchTarget } from './infinite-scroll-model'
import { CATEGORY_LISTING_KINDS } from './market-kinds'
import { tileArt } from './tile-art'
import { workflowGroup } from './workflow-model'
import { entryMaker, type Maker } from './makers'

export type KindFilter =
  | McpCategory
  | SkillScenario
  | WorkflowUse
  | PluginUse
  | 'theme'
  | 'avatarPack'
  | 'card'
  | 'botTemplate'
  | 'role'

/** What each kind can be narrowed to, in the order of its filters. */
export const KIND_FILTERS: Record<SortableMarketCategory, readonly KindFilter[]> = {
  mcp: ['development', 'cloud', 'design', 'data', 'search', 'productivity', 'bots'],
  skills: ['docs', 'frontend', 'backend', 'mobile', 'dev', 'security'],
  workflow: ['build', 'fix', 'review', 'care', 'plan'],
  templates: ['botTemplate', 'role'],
  plugins: ['channels', 'notices', 'panels', 'desktop'],
  themes: ['theme', 'avatarPack', 'card'],
}

/** Community directory scopes backing a category page (optionally narrowed by a sub-kind filter). */
export function kindScopes(
  kind: SortableMarketCategory,
  sort: CatalogSort,
  filter?: KindFilter | null,
): CommunityScope[] {
  const order = communitySortFor(sort)
  const make = (listingKind: PublishableKind): CommunityScope =>
    order ? { kind: listingKind, sort: order } : { kind: listingKind }
  if (kind === 'themes') {
    if (filter === 'theme') return [make('theme')]
    if (filter === 'avatarPack') return [make('avatar-pack')]
    if (filter === 'card') return [make('card')]
  }
  if (kind === 'templates') {
    if (filter === 'botTemplate') return [make('bot-template')]
    if (filter === 'role') return [make('role')]
  }
  return CATEGORY_LISTING_KINDS[kind].map(make)
}

/** Primary directory scope for a category (kept for compatibility with trouble/retry callers). */
export function kindScope(kind: SortableMarketCategory, sort: CatalogSort): CommunityScope {
  return kindScopes(kind, sort)[0] ?? {}
}

export const PACKS_SCOPE: CommunityScope = { kind: 'avatar-pack' }
export const CARDS_SCOPE: CommunityScope = { kind: 'card' }
export const BOT_TEMPLATES_SCOPE: CommunityScope = { kind: 'bot-template' }
export const ROLES_SCOPE: CommunityScope = { kind: 'role' }

interface Row {
  entry: DiscoverEntry
  title: string
  updatedAt: number | null
  order: number
  filter: KindFilter | null
  maker: string
  sectionIndex: number
}

export interface KindModel {
  entries: DiscoverEntry[]
  /** The filters something is under, in their order. */
  filters: readonly KindFilter[]
  /** Who made what is here, the one with the most first. */
  makers: { name: string; maker: Maker | null }[]
  /** Nothing has been read yet. */
  pending: boolean
  /** The list could not be read, which is not the same as one with nothing in it. */
  failed: boolean
  /** Whether anything here has a number of installs or connections. */
  counted: boolean
  tipped: boolean
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  nextCursor: string | null
  needsFullBuffer: boolean
  readyCount?: number
  loadingMore: boolean
  moreError: string | null
  localCount: number
  loadedCommunityCount: number
  communityScope: CommunityScope
  scopeTargets: ScopeFetchTarget[]
}

/** How often something was installed or connected; null while nobody counts it. */
export function entryCount(entry: DiscoverEntry, counts: MarketCounts | null): number | null {
  const named =
    entry.kind === 'mcp'
      ? counts?.['mcp-server']?.[entry.server.id]
      : entry.kind === 'skill'
        ? counts?.skill?.[entry.skill.id]
        : undefined
  if (named) return named.connects + named.installs
  return entry.kind === 'community' ? entry.item.installs : null
}

const entryTips = (entry: DiscoverEntry): number =>
  entry.kind === 'community' ? (entry.item.tips?.sum ?? 0) : 0

/** When something last changed, in ms; null when nothing says. */
export function entryChangedAt(entry: DiscoverEntry): number | null {
  if (entry.kind === 'mcp') return parseUpdatedTimestamp(entry.server.updated)
  if (entry.kind === 'community') return parseUpdatedTimestamp(entry.item.updatedAt)
  return null
}

const wordsOf = (item: CommunityItem) => ({
  name: `${item.slug} ${item.name}`,
  description: item.description,
  category: item.category,
  tags: item.tags,
})

function serverRows(src: DiscoverSources): { entry: DiscoverEntry; filter: KindFilter }[] {
  const sections = src.catalog?.sections ?? []
  // The first section holds picks of all the others; each server's own use is the section it is in.
  const use = new Map<string, string>()
  const servers = new Map<string, CatalogServer>()
  for (const section of sections) {
    for (const server of section.items) {
      if (!servers.has(server.id)) servers.set(server.id, server)
      if (section.id !== 'featured') use.set(server.id, section.id)
    }
  }
  return [...servers.values()].map((server) => ({
    entry: mcpEntry(server),
    filter: inferMcpCategory({
      id: server.id,
      title: server.title,
      description: server.description,
      sectionId: use.get(server.id) ?? 'featured',
    }),
  }))
}

/** What a kind's page has besides the listings of the directory. */
function localRows(
  kind: SortableMarketCategory,
  src: DiscoverSources,
  listed: readonly CommunityItem[],
  locale: string,
): { entry: DiscoverEntry; filter: KindFilter }[] {
  switch (kind) {
    case 'mcp':
      return serverRows(src)
    case 'skills':
      return (src.skills?.catalog ?? []).map((skill) => ({
        entry: skillEntry(skill),
        filter: inferSkillScenario(skill),
      }))
    case 'plugins':
      return src.nativePlugins.map((plugin) => ({
        entry: nativePluginEntry(plugin, locale),
        filter: 'desktop',
      }))
    case 'workflow': {
      const shown = new Set(listed.map((item) => item.id))
      return src.workflows
        .filter(
          (entry) =>
            workflowGroup(entry) === 'community' &&
            !(entry.origin?.kind === 'community' && shown.has(entry.origin.listingId)),
        )
        .map((entry) => ({
          entry: workflowEntry(entry, locale),
          filter: inferWorkflowUse({ name: entry.id }),
        }))
    }
    case 'templates':
    case 'themes':
      return []
  }
}

function filterOf(kind: SortableMarketCategory, item: CommunityItem): KindFilter | null {
  switch (kind) {
    case 'mcp':
      return inferMcpCategory({
        id: item.slug,
        title: item.name,
        description: item.description,
        category: item.category,
        tags: item.tags,
      })
    case 'skills':
      return inferSkillScenario({
        name: item.slug,
        description: item.description,
        category: item.category,
        tags: item.tags,
      })
    case 'workflow':
      return inferWorkflowUse(wordsOf(item))
    case 'plugins':
      return inferPluginUse(wordsOf(item))
    case 'themes':
      return item.kind === 'avatar-pack' ? 'avatarPack' : item.kind === 'card' ? 'card' : 'theme'
    case 'templates':
      return item.kind === 'bot-template' ? 'botTemplate' : item.kind === 'role' ? 'role' : null
  }
}

const appearanceSectionIndex = (filter: KindFilter | null): number =>
  filter === 'theme' ? 0 : filter === 'avatarPack' ? 1 : filter === 'card' ? 2 : 3

const templateSectionIndex = (filter: KindFilter | null): number =>
  filter === 'botTemplate' ? 0 : filter === 'role' ? 1 : 2

/** One kind's page: everything of that kind, narrowed and in the order asked for. */
export function buildKindModel(
  kind: SortableMarketCategory,
  src: DiscoverSources,
  view: { filter: KindFilter | null; maker: string | null; sort: CatalogSort },
  counts: MarketCounts | null,
  locale: string = currentLocale(),
): KindModel {
  const allScopes = kindScopes(kind, view.sort)
  const activeScopes = kindScopes(kind, view.sort, view.filter)

  const readScope = (scope: CommunityScope) => {
    const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
    return { scope, pages, meta: communityPaginationMeta(pages) }
  }

  // Read all category scopes so filter chips always know which sub-kinds have entries.
  const allReads = allScopes.map(readScope)
  const activeKeys = new Set(activeScopes.map((scope) => communityScopeKey(scope)))
  const activeReads = allReads.filter((read) => activeKeys.has(communityScopeKey(read.scope)))

  const allListedItems: CommunityItem[] = []
  for (const read of allReads) {
    const batch = listedWorkflows(src, read.pages?.items ?? [])
    for (const item of batch) allListedItems.push(item)
  }

  const local = localRows(kind, src, allListedItems, locale)

  const rows: Row[] = []
  const seen = new Set<string>()
  const add = (entry: DiscoverEntry, filter: KindFilter | null) => {
    if (seen.has(entry.key)) return
    seen.add(entry.key)
    rows.push({
      entry,
      title: entry.title,
      updatedAt: entryChangedAt(entry),
      order: rows.length,
      filter,
      maker: entryPublisherLabel(entry),
      sectionIndex:
        kind === 'themes'
          ? appearanceSectionIndex(filter)
          : kind === 'templates'
            ? templateSectionIndex(filter)
            : 0,
    })
  }
  for (const { entry, filter } of local) add(entry, filter)
  for (const item of allListedItems) add(communityEntry(item, locale), filterOf(kind, item))

  const has = new Set(rows.map((row) => row.filter))
  const makers = new Map<string, { name: string; maker: Maker | null; works: number }>()
  for (const { maker: name, entry } of rows) {
    if (!name) continue
    const one = makers.get(name) ?? { name, maker: entryMaker(entry), works: 0 }
    one.works += 1
    makers.set(name, one)
  }

  // For Appearance (`themes`) and Templates (`templates`) each sub-kind has its own server scope,
  // so selecting a sub-kind chip does NOT require full client draining!
  const subKindServerFiltered =
    (kind === 'themes' || kind === 'templates') && view.filter !== null && view.maker === null
  const whole = view.filter === null && view.maker === null
  const clientFiltered = (!whole && !subKindServerFiltered) || view.maker !== null

  const shown = rows.filter(
    (row) =>
      (view.filter === null || row.filter === view.filter) &&
      (view.maker === null || row.maker === view.maker),
  )

  const countOf = new Map(rows.map((row) => [row, entryCount(row.entry, counts) ?? -1]))
  const compareRows = (a: Row, b: Row): number => {
    if (view.sort === 'az') return a.title.localeCompare(b.title, locale)
    if (view.sort === 'recent') return compareByRecent(a, b)
    const tips = view.sort === 'tips' ? entryTips(b.entry) - entryTips(a.entry) : 0
    return tips || countOf.get(b)! - countOf.get(a)! || a.order - b.order
  }

  if ((kind === 'themes' || kind === 'templates') && view.filter === null) {
    // Keep multi-kind sections strictly sequential so loading more pages in one section never
    // inserts cards above a lower section that the user already scrolled into.
    shown.sort((a, b) => a.sectionIndex - b.sectionIndex || compareRows(a, b))
  } else {
    shown.sort(compareRows)
  }

  const scopeTargets: ScopeFetchTarget[] = activeReads.map(({ scope, meta }) => ({
    scope,
    hasMorePages: meta.hasMorePages,
    nextCursor: meta.nextCursor,
    loaded: meta.loaded,
    moreError: meta.moreError,
  }))

  const hasMorePages = scopeTargets.some((target) => target.hasMorePages)
  const nextCursor = scopeTargets.find((target) => target.hasMorePages)?.nextCursor ?? null
  const loadingMore = activeReads.some(({ meta }) => meta.loadingMore)
  const moreError = activeReads.find(({ meta }) => meta.moreError)?.meta.moreError ?? null
  const loadedCommunityCount = activeReads.reduce((sum, { meta }) => sum + meta.loaded, 0)
  const reportedCommunityTotal = activeReads.reduce((sum, { meta }) => sum + meta.count, 0)
  const anyOpen = activeReads.some(({ meta }) => meta.isOpen)

  // Compute finalized prefix length (`readyCount`) so newly fetched server pages never insert
  // ahead of already-shown items (prevents skips/duplicates on Most installed, Most tipped,
  // Recently updated, and multi-section Appearance).
  let readyCount: number | undefined
  if (!clientFiltered) {
    if ((kind === 'themes' || kind === 'templates') && view.filter === null) {
      if (hasMorePages) {
        // Stop right before the first section whose predecessor still has unread server pages.
        const incompleteSection = activeReads.findIndex(({ meta }) => meta.hasMorePages)
        if (incompleteSection >= 0) {
          let count = 0
          for (const row of shown) {
            if (row.sectionIndex <= incompleteSection) count += 1
            else break
          }
          readyCount = count
        }
      }
    } else if (view.sort === 'recent') {
      const oldest = activeReads
        .filter(({ meta }) => meta.hasMorePages)
        .flatMap(({ pages }) => pages?.items ?? [])
        .map((item) => parseUpdatedTimestamp(item.updatedAt))
        .reduce<number | null>(
          (least, at) => (at !== null && (least === null || at < least) ? at : least),
          null,
        )
      readyCount = countRecentReadyEntries(shown, oldest, hasMorePages)
    } else if ((view.sort === 'popular' || view.sort === 'tips') && local.length > 0) {
      const serverItems = activeReads
        .filter(({ meta }) => meta.hasMorePages)
        .flatMap(({ pages }) => pages?.items ?? [])
      const lowestMetric = serverItems
        .map((item) => (view.sort === 'tips' ? (item.tips?.sum ?? 0) : item.installs))
        .reduce<number | null>(
          (least, value) => (value !== null && (least === null || value < least) ? value : least),
          null,
        )
      readyCount = countRankedReadyEntries(
        shown.map((row) => ({
          metric: view.sort === 'tips' ? entryTips(row.entry) : (countOf.get(row) ?? -1),
        })),
        lowestMetric,
        hasMorePages,
      )
    }
  }

  const localCount = local.length
  const hasServerScopes = activeReads.length > 0
  const waiting =
    hasServerScopes && activeReads.every(({ pages }) => !pages || (pages.at === 0 && pages.loading))
  const ownPending =
    kind === 'mcp'
      ? !src.catalog && src.catalogPending
      : kind === 'skills'
        ? !src.skills && src.skillsPending
        : hasServerScopes
  const pending =
    rows.length === 0 &&
    ownPending &&
    (src.catalogOff ? kind === 'mcp' || kind === 'skills' : waiting)

  const totalCount = !clientFiltered
    ? Math.max(shown.length, (view.filter === null ? localCount : 0) + reportedCommunityTotal)
    : shown.length
  const totalIsOpen = !clientFiltered ? anyOpen : hasMorePages

  return {
    entries: shown.map((row) => row.entry),
    // While nothing is read yet they all stand there, so the row does not fill up later.
    filters: pending ? KIND_FILTERS[kind] : KIND_FILTERS[kind].filter((filter) => has.has(filter)),
    makers: [...makers.values()].sort((a, b) => b.works - a.works),
    pending,
    failed: Boolean(
      activeReads.find(({ pages }) => pages?.error)?.pages?.error ??
      (kind === 'mcp' ? src.catalog?.error : kind === 'skills' ? src.skills?.error : null),
    ),
    counted: [...countOf.values()].some((count) => count > 0),
    tipped: rows.some((row) => entryTips(row.entry) > 0),
    totalCount,
    totalIsOpen,
    hasMorePages,
    nextCursor,
    needsFullBuffer: clientFiltered || view.sort === 'az',
    readyCount,
    loadingMore,
    moreError,
    localCount,
    loadedCommunityCount,
    communityScope: activeScopes[0] ?? {},
    scopeTargets,
  }
}

/** The directory in the order things last changed, for the home page. */
export const RECENT_SCOPE: CommunityScope = { sort: 'recent' }

export interface HomeModel {
  /** What stands for each kind: its own things, the ones people know best first. */
  art: {
    mcp: DiscoverEntry[]
    skills: DiscoverEntry[]
    workflow: CommunityItem | null
    templates: DiscoverEntry[]
    plugins: DiscoverEntry[]
    themes: { dark: CommunityItem | null; light: CommunityItem | null; pack: CommunityItem | null }
  }
  popular: DiscoverEntry[]
  recent: DiscoverEntry[]
  pending: boolean
}

/** The things on each kind's card, by name; whatever is not there is filled up from the list. */
const SHOWN_FIRST = {
  mcp: ['github', 'notion', 'figma', 'sentry', 'linear', 'stripe', 'supabase', 'vercel'],
  skills: [
    'frontend-design',
    'pdf',
    'xlsx',
    'webapp-testing',
    'improve-animations',
    'docx',
    'security-best-practices',
    'pptx',
  ],
  plugins: ['telegram', 'discord', 'feishu', 'dynamic-island'],
  workflow: ['safe-refactor'],
  dark: ['rose-pine'],
  light: ['paper'],
  pack: ['origami'],
} as const

/**
 * The first `count` of a list, with those named by `first` ahead of the rest. Where `look` tells
 * two apart by their picture, the second of one look comes only when nothing else is left.
 */
function ahead<T>(
  list: readonly T[],
  first: readonly string[],
  names: (item: T) => string,
  count: number,
  look?: (item: T) => unknown,
): T[] {
  const picked: T[] = []
  for (const name of first) {
    const found =
      list.find((item) => !picked.includes(item) && names(item).split(' ').includes(name)) ??
      list.find((item) => !picked.includes(item) && names(item).includes(name))
    if (found) picked.push(found)
  }
  for (const item of list) if (!picked.includes(item)) picked.push(item)
  if (!look) return picked.slice(0, count)
  const looks = new Set<unknown>()
  const fresh = picked.filter((item) => !looks.has(look(item)) && looks.add(look(item)))
  return [...fresh, ...picked.filter((item) => !fresh.includes(item))].slice(0, count)
}

export function buildHomeModel(
  src: DiscoverSources,
  counts: MarketCounts | null,
  /** Whether something is left out because it is here already. */
  isHere: (entry: DiscoverEntry) => boolean,
  locale: string = currentLocale(),
): HomeModel {
  const page = src.communityPages[communityScopeKey({})]
  const lists = [
    page,
    src.communityPages[communityScopeKey(RECENT_SCOPE)],
    src.communityPages[communityScopeKey({ kind: 'theme' })],
    src.communityPages[communityScopeKey(PACKS_SCOPE)],
    src.communityPages[communityScopeKey(CARDS_SCOPE)],
    src.communityPages[communityScopeKey(BOT_TEMPLATES_SCOPE)],
    src.communityPages[communityScopeKey(ROLES_SCOPE)],
  ]
  const items = new Map<string, CommunityItem>()
  for (const list of lists) for (const item of list?.items ?? []) items.set(item.id, item)
  const listed = listedWorkflows(src, [...items.values()])
  const of = (kind: CommunityItem['kind']) => listed.filter((item) => item.kind === kind)

  const servers = serverRows(src).map((row) => row.entry)
  const skills = (src.skills?.catalog ?? []).map(skillEntry)
  const plugins = [
    ...of('agent-plugin').map((item) => communityEntry(item, locale)),
    ...src.nativePlugins.map((plugin) => nativePluginEntry(plugin, locale)),
  ]
  const known = (entry: DiscoverEntry): string =>
    entry.kind === 'mcp'
      ? `${(entry.server.brand ?? '').toLowerCase()} ${entry.server.id} ${entry.title}`.toLowerCase()
      : entry.kind === 'skill'
        ? entry.skill.name.toLowerCase()
        : entry.kind === 'native'
          ? entry.plugin.manifest.name.toLowerCase()
          : entry.kind === 'community'
            ? entry.item.slug.toLowerCase()
            : entry.key
  const slug = (item: CommunityItem): string => item.slug.toLowerCase()
  const themes = of('theme')
  const dark = ahead(
    themes.filter((item) => item.theme?.preview.dark),
    SHOWN_FIRST.dark,
    slug,
    1,
  )[0]
  const light = ahead(
    themes.filter((item) => item !== dark && item.theme?.preview.light),
    SHOWN_FIRST.light,
    slug,
    1,
  )[0]

  const free = [
    ...listed.map((item) => communityEntry(item, locale)),
    ...servers,
    ...skills,
  ].filter((entry) => !isHere(entry))
  const popular = free
    .map((entry, order) => ({ entry, order, count: entryCount(entry, counts) ?? 0 }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count || a.order - b.order)
    .slice(0, 6)
    .map((row) => row.entry)
  const recent = free
    .filter((entry) => entry.kind === 'community' && !popular.includes(entry))
    .sort((a, b) => (entryChangedAt(b) ?? 0) - (entryChangedAt(a) ?? 0))
    .slice(0, 6)

  return {
    art: {
      mcp: ahead(servers, SHOWN_FIRST.mcp, known, 4),
      skills: ahead(skills, SHOWN_FIRST.skills, known, 4, (entry) => {
        const art = tileArt(entry.subject)
        return art.type === 'glyph' ? art.icon : entry
      }),
      workflow:
        ahead(
          of('workflow').filter((item) => (item.steps?.length ?? 0) > 1),
          SHOWN_FIRST.workflow,
          slug,
          1,
        )[0] ?? null,
      templates: [
        ...of('bot-template').map((item) => communityEntry(item, locale)),
        ...of('role').map((item) => communityEntry(item, locale)),
      ].slice(0, 4),
      plugins: ahead(plugins, SHOWN_FIRST.plugins, known, 4),
      themes: {
        dark: dark ?? null,
        light: light ?? null,
        pack: ahead(of('avatar-pack'), SHOWN_FIRST.pack, slug, 1)[0] ?? null,
      },
    },
    popular,
    recent,
    pending: !page || (page.at === 0 && page.loading),
  }
}

// The lists of the Marketplace's kinds and of its home page: what is in each, by what it can
// be narrowed, and in what order it stands.

import {
  communityPaginationMeta,
  communitySortFor,
  compareByRecent,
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
import { LISTED_AS } from './market-kinds'
import { tileArt } from './tile-art'
import { workflowGroup } from './workflow-model'
import { entryMaker, type Maker } from './makers'

export type KindFilter =
  McpCategory | SkillScenario | WorkflowUse | PluginUse | 'theme' | 'avatarPack'

/** What each kind can be narrowed to, in the order of its filters. */
export const KIND_FILTERS: Record<SortableMarketCategory, readonly KindFilter[]> = {
  mcp: ['development', 'cloud', 'design', 'data', 'search', 'productivity', 'bots'],
  skills: ['docs', 'frontend', 'backend', 'mobile', 'dev', 'security'],
  workflow: ['build', 'fix', 'review', 'care', 'plan'],
  plugins: ['channels', 'notices', 'panels', 'desktop'],
  themes: ['theme', 'avatarPack'],
  cards: [],
}

/** The part of the directory a kind's page reads. */
export function kindScope(kind: SortableMarketCategory, sort: CatalogSort): CommunityScope {
  const order = communitySortFor(sort)
  return order ? { kind: LISTED_AS[kind], sort: order } : { kind: LISTED_AS[kind] }
}

export const PACKS_SCOPE: CommunityScope = { kind: 'avatar-pack' }

interface Row {
  entry: DiscoverEntry
  title: string
  updatedAt: number | null
  order: number
  filter: KindFilter | null
  maker: string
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
    case 'themes':
    case 'cards':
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
      return item.kind === 'avatar-pack' ? 'avatarPack' : 'theme'
    case 'cards':
      return null
  }
}

/** One kind's page: everything of that kind, narrowed and in the order asked for. */
export function buildKindModel(
  kind: SortableMarketCategory,
  src: DiscoverSources,
  view: { filter: KindFilter | null; maker: string | null; sort: CatalogSort },
  counts: MarketCounts | null,
  locale: string = currentLocale(),
): KindModel {
  const scope = kindScope(kind, view.sort)
  const pages = src.catalogOff ? undefined : src.communityPages[communityScopeKey(scope)]
  const listed = communityPaginationMeta(pages)
  const items = listedWorkflows(src, pages?.items ?? [])
  const packs =
    kind === 'themes' && !src.catalogOff
      ? (src.communityPages[communityScopeKey(PACKS_SCOPE)]?.items ?? [])
      : []
  const local = localRows(kind, src, items, locale)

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
    })
  }
  for (const { entry, filter } of local) add(entry, filter)
  for (const item of [...items, ...packs]) add(communityEntry(item, locale), filterOf(kind, item))

  const has = new Set(rows.map((row) => row.filter))
  const makers = new Map<string, { name: string; maker: Maker | null; works: number }>()
  for (const { maker: name, entry } of rows) {
    if (!name) continue
    const one = makers.get(name) ?? { name, maker: entryMaker(entry), works: 0 }
    one.works += 1
    makers.set(name, one)
  }

  const whole = view.filter === null && view.maker === null
  const shown = rows.filter(
    (row) =>
      (view.filter === null || row.filter === view.filter) &&
      (view.maker === null || row.maker === view.maker),
  )
  const countOf = new Map(rows.map((row) => [row, entryCount(row.entry, counts) ?? -1]))
  shown.sort((a, b) => {
    if (view.sort === 'az') return a.title.localeCompare(b.title, locale)
    if (view.sort === 'recent') return compareByRecent(a, b)
    const tips = view.sort === 'tips' ? entryTips(b.entry) - entryTips(a.entry) : 0
    return tips || countOf.get(b)! - countOf.get(a)! || a.order - b.order
  })

  const localCount = local.length + packs.length
  const waiting = !pages || (pages.at === 0 && pages.loading)
  const ownPending =
    kind === 'mcp'
      ? !src.catalog && src.catalogPending
      : kind === 'skills'
        ? !src.skills && src.skillsPending
        : true
  const oldest = (pages?.items ?? [])
    .map((item) => parseUpdatedTimestamp(item.updatedAt))
    .reduce<number | null>(
      (least, at) => (at !== null && (least === null || at < least) ? at : least),
      null,
    )
  const pending =
    rows.length === 0 &&
    ownPending &&
    (src.catalogOff ? kind === 'mcp' || kind === 'skills' : waiting)
  return {
    entries: shown.map((row) => row.entry),
    // While nothing is read yet they all stand there, so the row does not fill up later.
    filters: pending ? KIND_FILTERS[kind] : KIND_FILTERS[kind].filter((filter) => has.has(filter)),
    makers: [...makers.values()].sort((a, b) => b.works - a.works),
    pending,
    failed: Boolean(
      src.communityPages[communityScopeKey(kindScope(kind, view.sort))]?.error ??
      (kind === 'mcp' ? src.catalog?.error : kind === 'skills' ? src.skills?.error : null),
    ),
    counted: [...countOf.values()].some((count) => count > 0),
    tipped: rows.some((row) => entryTips(row.entry) > 0),
    totalCount: whole ? Math.max(rows.length, localCount + listed.count) : shown.length,
    totalIsOpen: whole ? listed.isOpen : listed.hasMorePages,
    hasMorePages: listed.hasMorePages,
    nextCursor: listed.nextCursor,
    needsFullBuffer: !whole || view.sort === 'az',
    readyCount:
      view.sort === 'recent' && whole
        ? countRecentReadyEntries(shown, oldest, listed.hasMorePages)
        : undefined,
    loadingMore: listed.loadingMore,
    moreError: listed.moreError,
    localCount,
    loadedCommunityCount: listed.loaded,
    communityScope: scope,
  }
}

/** The directory in the order things last changed, for the home page. */
export const RECENT_SCOPE: CommunityScope = { sort: 'recent' }

export interface HomeModel {
  /** What stands for each kind: its own things, the ones people know best first. */
  art: {
    mcp: DiscoverEntry[]
    skills: DiscoverEntry[]
    plugins: DiscoverEntry[]
    workflow: CommunityItem | null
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
      mcp: ahead(servers, SHOWN_FIRST.mcp, known, 8),
      skills: ahead(skills, SHOWN_FIRST.skills, known, 8, (entry) => {
        const art = tileArt(entry.subject)
        return art.type === 'glyph' ? art.icon : entry
      }),
      plugins: ahead(plugins, SHOWN_FIRST.plugins, known, 4),
      workflow:
        ahead(
          of('workflow').filter((item) => (item.steps?.length ?? 0) > 1),
          SHOWN_FIRST.workflow,
          slug,
          1,
        )[0] ?? null,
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

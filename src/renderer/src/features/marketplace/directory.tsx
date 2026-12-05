// Marketplace v2 目录外壳（B-1）：
// 顶层收敛为 3 个空间（Discover / Installed / Published），配对 >=2 台主机时显性渲染主机切换胶囊，
// 全站 Discover 统一为安静平铺的 2 列列表行，彻底移除 3 列 Featured 大卡片与越界全局发现横幅。

import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  File02Icon,
  FilterHorizontalIcon,
  Flowchart01Icon,
  Folder01Icon,
  GithubIcon,
  PlugSocketIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  SKILL_CATEGORIES,
  displayTitle,
  type CatalogServer,
  type CatalogSkill,
  type MarketCatalog,
  type MarketSkills,
  type SkillCategory,
} from '@shared/marketplace'
import type { WireWorkflowEntry } from '@shared/workflow'
import type { CommunityItem } from '@shared/market-community'
import type { PublishKind } from '@shared/market-publish'
import {
  Dropdown,
  EmptyState,
  Icon,
  SearchField,
} from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { isMac, isWeb } from '@renderer/lib/platform'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import {
  SEARCH_MAX,
  SEARCH_MIN,
  communityScopeKey,
  type CommunityPages,
  type CommunityScope,
  type MarketSearchState,
} from '@renderer/stores/marketplace'
import {
  openMarketplace,
  openSettingsRow,
  openWorkflowEditor,
  setMarketplaceHost,
  setMarketplaceSubtab,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostName, useNamesHosts, useWindowHost } from '@renderer/stores/window-host'
import { CommunityRow } from './community'
import { AddSkillDialog } from './dialogs'
import { useAttentionSummary } from './hooks'
import { InstalledView } from './installed'
import { LocalSkillPreviewDialog } from './local-skill-dialog'
import { McpAddDialog } from './mcp-review'
import {
  catalogServers,
  fromCatalog,
  itemKey,
  matchesQuery,
  skillMatches,
} from './model'
import { MarketAway } from './parts'
import { usePluginInstall } from './plugin-hooks'
import { AddPluginGithubDialog } from './plugin-install'
import { PublishedView, PublishMenu } from './published'
import { usePublishedStore } from './published-hooks'
import {
  AddButton,
  ItemRow,
  KindTag,
  MoreButton,
  OfficialBadge,
  Publisher,
  QuietNote,
  SkeletonRow,
  SkeletonSection,
} from './rows'
import { SkillRow } from './skills'
import {
  communitySubject,
  serverSubject,
  skillSubject,
  workflowSubject,
  type TileSubject,
} from './tile-art'
import { addWorkflowFromFile, retryWorkflows, useWorkflows } from './workflow-actions'
import { workflowGroup, workflowMatches, workflowName } from './workflow-model'
import { AddWorkflowDialog, WorkflowRow, WorkflowSections } from './workflows'

/** Discover 二级品类胶囊，严格按设计规范排列，不放虚线占位框。 */
const DISCOVER_TABS: readonly MarketplaceTab[] = ['all', 'plugins', 'skills', 'mcp', 'workflow']

/** 每个分组默认展示行数与点击“展开更多”增量。 */
const SECTION_ROWS = 6
const ALL_PREVIEW_ROWS = 4
const MORE_STEP = 60

/** 搜索输入防抖时间（保留本地缓存平滑追加，避免闪跳）。 */
const SEARCH_DELAY_MS = 260

/** Discover › Skills 场景分类显示顺序。 */
const SKILL_CATEGORY_ORDER: readonly SkillCategory[] = [
  'documents',
  'frontend',
  'backend',
  'cloud',
  'development',
  'design',
  'security',
  'research',
  'automation',
]

type TopSpace = 'discover' | 'installed' | 'published'

type Entry =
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

interface Section {
  id: string
  /** 为 null 时渲染标题骨架占位。 */
  title: string | null
  entries: Entry[]
  /** 尚在加载中的骨架行数量。 */
  pending: number
  /** 分组提示（如离线错误重试条）。 */
  note?: ReactNode
  /** 社区分页加载更多控制器。 */
  more?: SectionMore
  /** 标题后简短说明。 */
  caption?: string
  /** 标题右侧快捷动作（如 All 首页每区的 View all ›）。 */
  viewAll?: { label: string; onClick(): void }
  /** 该区默认展示上限，缺省使用 SECTION_ROWS。 */
  limit?: number
}

interface SectionMore {
  next: boolean
  loading: boolean
  error: string | null
  load(): void
}

const mcpEntry = (server: CatalogServer): Entry => ({
  kind: 'mcp',
  key: itemKey({ kind: 'mcp', id: server.id }),
  title: server.title,
  subject: serverSubject(server),
  server,
})

const skillEntry = (skill: CatalogSkill): Entry => ({
  kind: 'skill',
  key: itemKey({ kind: 'skill', id: skill.id }),
  title: displayTitle(skill.name),
  subject: skillSubject(skill.name),
  skill,
})

const workflowEntry = (workflow: WireWorkflowEntry): Entry => ({
  kind: 'workflow',
  key: itemKey({ kind: 'workflow', id: workflow.id }),
  title: workflowName(workflow, currentLocale()),
  subject: workflowSubject(workflow),
  workflow,
})

const communityEntry = (item: CommunityItem): Entry => ({
  kind: 'community',
  key: itemKey({ kind: 'community', id: item.id }),
  title: item.name,
  subject: communitySubject(item),
  item,
})

interface Sources {
  catalog: MarketCatalog | null
  catalogPending: boolean
  skills: MarketSkills | null
  skillsPending: boolean
  workflows: WireWorkflowEntry[]
  workflowsPending: boolean
  search: MarketSearchState | null
  communityPages: Record<string, CommunityPages>
  loadMoreCommunity(scope: CommunityScope): void
  retrySkillRepository(id: string): Promise<void>
}

const tabKind = (tab: MarketplaceTab): PublishKind | null =>
  tab === 'plugins'
    ? 'agent-plugin'
    : tab === 'skills'
      ? 'skill'
      : tab === 'mcp'
        ? 'mcp-server'
        : tab === 'workflow'
          ? 'workflow'
          : null

function communityScope(tab: MarketplaceTab, query: string): CommunityScope {
  const kind = tabKind(tab)
  const q = query.slice(0, SEARCH_MAX)
  return { ...(kind ? { kind } : {}), ...(q ? { q } : {}) }
}

function moreOf(src: Sources, scope: CommunityScope, pages: CommunityPages): SectionMore {
  return {
    next: pages.next !== null,
    loading: pages.loading,
    error: pages.moreError,
    load: () => src.loadMoreCommunity(scope),
  }
}

function useSources(): Sources {
  const { useMarketplaceStore } = useHostScope()
  const catalog = useMarketplaceStore((s) => s.catalog)
  const catalogPending = useMarketplaceStore((s) => !s.catalog && !s.catalogError)
  const skills = useMarketplaceStore((s) => s.skills)
  const skillsPending = useMarketplaceStore((s) => !s.skills && !s.skillsError)
  const search = useMarketplaceStore((s) => s.search)
  const { entries: workflows, loaded: workflowsLoaded } = useWorkflows()
  const workflowsPending = !workflowsLoaded
  const communityPages = useMarketplaceStore((s) => s.communityPages)
  return useMemo(
    () => ({
      catalog,
      catalogPending,
      skills,
      skillsPending,
      workflows,
      workflowsPending,
      search,
      communityPages,
      loadMoreCommunity: (scope: CommunityScope) =>
        void useMarketplaceStore.getState().loadMoreCommunity(scope),
      retrySkillRepository: (id: string) =>
        useMarketplaceStore.getState().loadSkillRepository(id, true),
    }),
    [
      catalog,
      catalogPending,
      skills,
      skillsPending,
      workflows,
      workflowsPending,
      search,
      communityPages,
      useMarketplaceStore,
    ],
  )
}

function sectionTitle(id: string, t: TFunction<'marketplace'>): string {
  switch (id) {
    case 'featured':
      return t('sections.featured')
    case 'development':
      return t('sections.development')
    case 'data':
      return t('sections.data')
    case 'productivity':
      return t('sections.productivity')
    case 'design':
      return t('sections.design')
    default:
      return t('sections.other')
  }
}

function mcpSections(src: Sources, t: TFunction<'marketplace'>, skip: string | null): Section[] {
  if (!src.catalog) {
    return src.catalogPending ? [{ id: 'mcp-pending', title: null, entries: [], pending: 6 }] : []
  }
  return src.catalog.sections
    .filter((section) => section.id !== skip)
    .map((section) => ({
      id: `mcp-${section.id}`,
      title: sectionTitle(section.id, t),
      entries: section.items.map(mcpEntry),
      pending: 0,
    }))
}

/**
 * 社区通用分组（未登录时仍正常展示公开条目，绝不锁成登录墙）。
 */
function communitySections(
  src: Sources,
  t: TFunction<'marketplace'>,
  kind: PublishKind | null,
): Section[] {
  const scope: CommunityScope = kind ? { kind } : {}
  const pages = src.communityPages[communityScopeKey(scope)]
  if (!pages || (pages.at === 0 && pages.loading)) {
    return [{ id: 'community', title: t('sections.community'), entries: [], pending: 2 }]
  }
  const sections: Section[] = []
  if (pages.yours.length > 0) {
    sections.push({
      id: 'yours',
      title: t('sections.yours'),
      entries: pages.yours.map(communityEntry),
      pending: 0,
    })
  }
  if (pages.items.length > 0 || pages.next) {
    sections.push({
      id: 'community',
      title: t('sections.community'),
      entries: pages.items.map(communityEntry),
      pending: 0,
      more: moreOf(src, scope, pages),
    })
  }
  return sections
}

/**
 * Discover › Plugins：严格 2 列安静平铺（官方插件置顶，不再使用 3 列大卡片）。
 */
function pluginSections(src: Sources, t: TFunction<'marketplace'>): Section[] {
  const scope = communityScope('plugins', '')
  const pages = src.communityPages[communityScopeKey(scope)]
  if (!pages || (pages.at === 0 && pages.loading)) {
    return [{ id: 'plugins-pending', title: t('sections.plugins'), entries: [], pending: 4 }]
  }
  const official = pages.items.filter((item) => item.official)
  const rest = pages.items.filter((item) => !item.official)
  const sections: Section[] = []
  if (official.length > 0) {
    sections.push({
      id: 'plugins-official',
      title: t('sections.officialPlugins'),
      entries: official.map(communityEntry),
      pending: 0,
    })
  }
  if (pages.yours.length > 0) {
    sections.push({
      id: 'yours',
      title: t('sections.yours'),
      entries: pages.yours.map(communityEntry),
      pending: 0,
    })
  }
  if (rest.length > 0 || pages.next) {
    sections.push({
      id: 'community',
      title: t('sections.community'),
      entries: rest.map(communityEntry),
      pending: 0,
      more: moreOf(src, scope, pages),
    })
  }
  return sections
}

/**
 * Discover › All 首页：
 * 彻底移除 3 列 Featured 大卡与 From Anthropic 大区，均衡展示 4 大品类 2 列平铺行。
 */
function allSections(src: Sources, t: TFunction<'marketplace'>): Section[] {
  const allCommunity = src.communityPages[communityScopeKey({})]
  const pluginItems = (allCommunity?.items ?? []).filter((item) => item.kind === 'agent-plugin')
  const communityWorkflows = (allCommunity?.items ?? []).filter((item) => item.kind === 'workflow')
  const communitySkills = (allCommunity?.items ?? []).filter((item) => item.kind === 'skill')
  const allSkills = src.skills?.catalog ?? []
  const orderedSkills = [...allSkills].sort(
    (a, b) => Number(b.official) - Number(a.official) || a.name.localeCompare(b.name),
  )
  const allMcp = catalogServers(src.catalog)
  const sections: Section[] = [
    {
      id: 'all-plugins',
      title: t('page.tabs.plugins'),
      entries: pluginItems.map(communityEntry),
      pending: !allCommunity || (allCommunity.at === 0 && allCommunity.loading) ? 2 : 0,
      limit: ALL_PREVIEW_ROWS,
      viewAll: { label: t('v2.viewAll'), onClick: () => setMarketplaceTab('plugins') },
    },
    {
      id: 'all-skills',
      title: t('page.tabs.skills'),
      entries: [...orderedSkills.map(skillEntry), ...communitySkills.map(communityEntry)],
      pending: src.skillsPending ? 4 : 0,
      limit: ALL_PREVIEW_ROWS,
      viewAll: { label: t('v2.viewAll'), onClick: () => setMarketplaceTab('skills') },
    },
    {
      id: 'all-mcp',
      title: t('page.tabs.mcp'),
      entries: allMcp.map(mcpEntry),
      pending: src.catalogPending ? 4 : 0,
      limit: ALL_PREVIEW_ROWS,
      viewAll: { label: t('v2.viewAll'), onClick: () => setMarketplaceTab('mcp') },
    },
    {
      id: 'all-workflows',
      title: t('page.tabs.workflow'),
      entries: [
        ...src.workflows.map(workflowEntry),
        ...communityWorkflows.map(communityEntry),
      ],
      pending: src.workflowsPending ? 2 : 0,
      limit: ALL_PREVIEW_ROWS,
      viewAll: { label: t('v2.viewAll'), onClick: () => setMarketplaceTab('workflow') },
    },
  ]
  if (allCommunity && allCommunity.yours.length > 0) {
    sections.push({
      id: 'yours',
      title: t('sections.yours'),
      entries: allCommunity.yours.map(communityEntry),
      pending: 0,
    })
  }
  return sections
}

/**
 * Discover › Skills（B-2）：
 * 按场景分类分组（不再按 12 个 GitHub 仓库刷屏），支持右上 Publisher 下拉筛选，
 * 8 大官方品牌统一置顶并标 Official 徽标。
 */
function skillSections(
  src: Sources,
  t: TFunction<'marketplace'>,
  publisherFilter: string,
): Section[] {
  if (!src.skills) {
    return src.skillsPending
      ? [{ id: 'skills-pending', title: null, entries: [], pending: 6 }]
      : communitySections(src, t, 'skill')
  }
  const filteredCatalog =
    publisherFilter === 'all'
      ? src.skills.catalog
      : publisherFilter === 'official'
        ? src.skills.catalog.filter((s) => s.official || s.trust === 'official')
        : src.skills.catalog.filter((s) => s.publisher === publisherFilter)

  const byCategory = new Map<SkillCategory, CatalogSkill[]>()
  for (const skill of filteredCatalog) {
    const cat: SkillCategory =
      skill.category && SKILL_CATEGORIES.includes(skill.category) ? skill.category : 'development'
    const list = byCategory.get(cat) ?? []
    list.push(skill)
    byCategory.set(cat, list)
  }

  const sections: Section[] = []
  for (const category of SKILL_CATEGORY_ORDER) {
    const list = byCategory.get(category)
    if (!list || list.length === 0) continue
    // 场景内官方品牌优先、其次按名称稳定排序。
    const sorted = [...list].sort(
      (a, b) => Number(b.official) - Number(a.official) || a.name.localeCompare(b.name),
    )
    sections.push({
      id: `skill-cat-${category}`,
      title: t(`skills.categories.${category}`),
      entries: sorted.map(skillEntry),
      pending: 0,
    })
  }

  // 若有仓库拉取失败，提供克制的单条重试提示，不再每个仓库拉成独立大区。
  const failedRepo = src.skills.repositories?.find((r) => r.error !== null)
  if (failedRepo && sections.length > 0) {
    sections[0] = {
      ...sections[0]!,
      note: (
        <QuietNote action={<Retry onRetry={() => src.retrySkillRepository(failedRepo.id)} />}>
          {t('notes.skillRepositoryStale', {
            repository: failedRepo.id,
            error: failedRepo.error,
          })}
        </QuietNote>
      ),
    }
  }

  // 合并 Kettu Marketplace 社区技能（按发布者筛选同样生效）。
  const scope: CommunityScope = { kind: 'skill' }
  const pages = src.communityPages[communityScopeKey(scope)]
  if (pages && (pages.items.length > 0 || pages.yours.length > 0)) {
    const matchPub = (item: CommunityItem) =>
      publisherFilter === 'all'
        ? true
        : publisherFilter === 'official'
          ? item.official
          : item.handle === publisherFilter ||
            (publisherFilter === 'Kettu Labs' && item.official)
    const yours = pages.yours.filter(matchPub)
    const items = pages.items.filter(matchPub)
    if (yours.length > 0) {
      sections.push({
        id: 'yours',
        title: t('sections.yours'),
        entries: yours.map(communityEntry),
        pending: 0,
      })
    }
    if (items.length > 0 || (publisherFilter === 'all' && pages.next)) {
      sections.push({
        id: 'community-skills',
        title: t('sections.community'),
        entries: items.map(communityEntry),
        pending: 0,
        more: publisherFilter === 'all' ? moreOf(src, scope, pages) : undefined,
      })
    }
  }

  return sections
}

/**
 * 搜索结果分组：
 * 本地缓存优先立即呈现，远端 MCP Registry / 社区搜索结果回来后平滑去重追加，避免列表闪白。
 */
function foundSections(
  src: Sources,
  t: TFunction<'marketplace'>,
  tab: MarketplaceTab,
  query: string,
  registry: string | null,
  publisherFilter: string,
): Section[] {
  const sections: Section[] = []
  if (tab === 'all' || tab === 'skills') {
    const matchedSkills = (src.skills?.catalog ?? [])
      .filter((s) => skillMatches(s, query))
      .filter((s) =>
        tab !== 'skills' || publisherFilter === 'all'
          ? true
          : publisherFilter === 'official'
            ? s.official || s.trust === 'official'
            : s.publisher === publisherFilter,
      )
    sections.push({
      id: 'found-skills',
      title: t('sections.skills'),
      entries: matchedSkills.map(skillEntry),
      pending: src.skillsPending ? 2 : 0,
    })
  }
  if (tab === 'all') {
    sections.push({
      id: 'found-workflows',
      title: t('sections.workflow'),
      entries: src.workflows
        .filter((s) => workflowMatches(s, query, currentLocale()))
        .map(workflowEntry),
      pending: src.workflowsPending ? 2 : 0,
    })
  }
  if (tab === 'all' || tab === 'mcp') {
    const localMcp = catalogServers(src.catalog).filter((server) =>
      matchesQuery(fromCatalog(server), query),
    )
    if (registry !== null) {
      const search = src.search?.query === registry ? src.search : null
      const remoteItems = search?.result?.items ?? search?.previousResult?.items ?? []
      const seen = new Set(localMcp.map((s) => s.id))
      const merged = [
        ...localMcp,
        ...remoteItems.filter((item) => !seen.has(item.id)),
      ]
      sections.push({
        id: 'found-registry',
        title: t('sections.mcp'),
        entries: merged.map(mcpEntry),
        pending: search?.loading && merged.length === 0 ? 4 : 0,
      })
    } else {
      sections.push({
        id: 'found-mcp',
        title: t('sections.mcp'),
        entries: localMcp.map(mcpEntry),
        pending: src.catalogPending ? 2 : 0,
      })
    }
  }
  const scope = communityScope(tab, query)
  const found = src.communityPages[communityScopeKey(scope)]
  const first = !found || (found.at === 0 && found.loading)
  if (found || tab === 'plugins' || tab === 'all') {
    sections.push({
      id: 'found-community',
      title: t('sections.community'),
      entries: first ? [] : [...found.yours, ...found.items].map(communityEntry),
      pending: first ? 2 : 0,
      ...(found && !first ? { more: moreOf(src, scope, found) } : {}),
    })
  }
  return sections
}

function workflowCommunity(
  src: Sources,
  t: TFunction<'marketplace'>,
  query: string,
): Section | null {
  const title = t('sections.community')
  const locale = currentLocale()
  const added = src.workflows.filter(
    (entry) => workflowGroup(entry) === 'community' && workflowMatches(entry, query, locale),
  )
  const listings = new Set(
    added.flatMap((entry) => (entry.origin?.kind === 'community' ? [entry.origin.listingId] : [])),
  )
  const scope = communityScope('workflow', query)
  const pages = src.communityPages[communityScopeKey(scope)]
  const loading = !pages || (pages.at === 0 && pages.loading)
  const items = loading ? [] : [...pages.yours, ...pages.items]
  const seen = new Set<string>()
  const rest = items.filter((item) => {
    if (listings.has(item.id) || seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
  const section: Section = {
    id: 'community',
    title,
    entries: [...added.map(workflowEntry), ...rest.map(communityEntry)],
    pending: loading ? 2 : 0,
    ...(pages && !loading ? { more: moreOf(src, scope, pages) } : {}),
  }
  if (section.entries.length === 0 && section.pending === 0 && !section.note) {
    if (query) return null
    section.note = <p className="k-mkt-section-note">{t('workflow.communityEmpty')}</p>
  }
  return section
}

function WorkflowTab({ query }: { query: string }) {
  const { t } = useTranslation('marketplace')
  const src = useSources()
  const section = useMemo(() => workflowCommunity(src, t, query), [src, t, query])
  return (
    <>
      <Notes tab="workflow" registry={null} query={query} />
      <WorkflowSections
        query={query}
        community={section && <SectionView tab="workflow" section={section} index={0} />}
      />
    </>
  )
}

/** 顶栏显性主机切换胶囊（#3845）：配对 >=2 台主机时始终可见。 */
function HostSwitcherPill() {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const others = useOtherHosts()
  const hostName = useHostName()
  if (others.length === 0) return null
  const currentAway =
    scope.hostId !== null &&
    isAway(others.find((host) => host.id === scope.hostId)?.connection ?? null)
  const items = [
    { label: t('v2.hostMenuHeading'), heading: true as const },
    {
      label: hostName(null),
      icon: ComputerIcon,
      checked: scope.hostId === null,
      onSelect: () => setMarketplaceHost(null),
    },
    ...others.map((host) => ({
      label: host.name,
      description: isAway(host.connection) ? t('v2.hostOffline') : undefined,
      icon: ComputerIcon,
      checked: scope.hostId === host.id,
      onSelect: () => setMarketplaceHost(host.id),
    })),
  ]
  return (
    <Dropdown
      align="end"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="k-v2-host-pill"
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={t('v2.switchHost')}
          onClick={toggle}
        >
          <span className="k-v2-host-dot" data-away={currentAway ? '' : undefined} aria-hidden />
          <span>{hostName(scope.hostId)}</span>
          <Icon icon={ArrowDown01Icon} size={13} />
        </button>
      )}
    />
  )
}

/** Discover 二级栏右侧的极简状态说明（未登录时轻声提示公开目录并可点登录）。 */
function DiscoverStatusHint() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const status = useAccountStore((s) => s.status)
  const here = hostId === null && !isWeb
  if (cloudOff) {
    return (
      <span className="k-v2-guest-note">
        <span>{t('v2.cloudOffShort')}</span>
        {here && (
          <button
            type="button"
            className="k-v2-guest-note__link"
            onClick={() => openSettingsRow('general', null, 'cloud')}
          >
            {t('community.openSettings')}
          </button>
        )}
      </span>
    )
  }
  if (status?.state === 'signed-in') return null
  return (
    <span className="k-v2-guest-note">
      <span>{t('v2.guestBrowsing')}</span>
      {here && (
        <button
          type="button"
          className="k-v2-guest-note__link"
          onClick={() => void signIn()}
        >
          {t('community.signIn')}
        </button>
      )}
    </span>
  )
}

export function Directory({
  tab,
  subtab,
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)
  const skillsData = useMarketplaceStore((s) => s.skills)
  const [dialog, setDialog] = useState<'mcp' | 'skill' | 'workflow' | 'plugin' | null>(null)
  const [localSkillFolder, setLocalSkillFolder] = useState<string | null>(null)
  const [skillPublisher, setSkillPublisher] = useState<string>('all')
  const pluginInstall = usePluginInstall()
  const namesHosts = useNamesHosts()
  const windowHost = useWindowHost()
  const hostName = useHostName()
  const attention = useAttentionSummary()
  const publishedStore = usePublishedStore()
  const account = publishedStore((s) => s.account)

  const space: TopSpace =
    tab === 'installed' ? 'installed' : tab === 'published' ? 'published' : 'discover'
  const published = space === 'published'

  useEffect(() => {
    void publishedStore.getState().loadAccount()
  }, [publishedStore])

  const q = query.trim()
  const [filter, setFilter] = useState(q)
  useEffect(() => {
    const timer = setTimeout(() => setFilter(q), q ? SEARCH_DELAY_MS : 0)
    return () => clearTimeout(timer)
  }, [q])

  const registry =
    (tab === 'all' || tab === 'mcp') && filter.length >= SEARCH_MIN
      ? filter.slice(0, SEARCH_MAX)
      : null

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (registry === null) store.clearSearch()
    else void store.find(registry)
  }, [registry, useMarketplaceStore])

  const lists = space === 'discover'
  const communityKey = lists ? communityScopeKey(communityScope(tab, filter)) : null
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!filter) store.clearCommunitySearch()
    if (communityKey !== null) store.ensureCommunity(communityScope(tab, filter))
    // communityKey 已涵盖 tab 与 filter 组合。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityKey, useMarketplaceStore])

  // 账号登录状态或云服务开关变化时，刷新社区列表。
  const accountState = useAccountStore((s) => s.status?.state ?? null)
  const cloudOff = useCloudOffHere()
  useEffect(() => {
    if (scope.hostId !== null || accountState === null) return
    const expected = accountState === 'signed-in' && !cloudOff
    const store = useMarketplaceStore.getState()
    const stale = Object.values(store.communityPages).some(
      (page) => !page.loading && page.signedIn !== expected,
    )
    if (stale) {
      useMarketplaceStore.setState({ communityPages: {} })
      void store.loadCommunity({}, true)
      if (communityKey !== null && communityKey !== communityScopeKey({})) {
        void store.loadCommunity(communityScope(tab, filter), true)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountState, cloudOff, scope.hostId, useMarketplaceStore])

  // 汇总 Discover › Skills 发布者下拉项（官方 8 大品牌排前）。
  const skillPublishers = useMemo(() => {
    const seen = new Map<string, boolean>()
    for (const repo of skillsData?.repositories ?? []) {
      seen.set(repo.publisher, repo.trust === 'official')
    }
    for (const skill of skillsData?.catalog ?? []) {
      if (!seen.has(skill.publisher)) seen.set(skill.publisher, skill.official)
    }
    return [...seen.entries()].sort(
      (a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]),
    )
  }, [skillsData])

  // 本地目录添加 Skill：先打开预检确认弹窗（修复 #4027），绝不静默直接落盘。
  const pickLocalSkillFolder = async () => {
    const picked = await scope.api.dialogs.openProject()
    if (picked) setLocalSkillFolder(picked)
  }

  const addPluginFolder = async () => {
    const path = await scope.api.dialogs.openProject()
    if (path) {
      void pluginInstall.start(
        { kind: 'local', path },
        { onInstalled: () => setMarketplaceTab('installed', 'plugins') },
      )
    }
  }

  // 右侧上下文主按钮：随当前空间与子分类动态切换。
  const primaryAction = (() => {
    if (published) {
      return account ? <PublishMenu /> : null
    }
    if (
      (space === 'discover' && tab === 'workflow') ||
      (space === 'installed' && subtab === 'workflows')
    ) {
      return (
        <Button
          size="md"
          icon={<Icon icon={Add01Icon} size={15} />}
          onClick={() => openWorkflowEditor(null, scope.hostId)}
        >
          {t('workflow.create.rowTitle')}
        </Button>
      )
    }
    if (space === 'installed' && subtab === 'mcp') {
      return (
        <Button
          size="md"
          icon={<Icon icon={Add01Icon} size={15} />}
          onClick={() => setDialog('mcp')}
        >
          {t('mcp.addServer')}
        </Button>
      )
    }
    return (
      <Dropdown
        align="end"
        className="k-mkt-add"
        items={[
          { label: t('add.heading'), heading: true },
          {
            label: t('add.pluginGithub'),
            description: t('add.pluginGithubLine'),
            icon: GithubIcon,
            onSelect: () => setDialog('plugin'),
          },
          ...(isWeb
            ? []
            : [
                {
                  label: t('add.pluginFolder'),
                  description: t('add.pluginFolderLine'),
                  icon: Folder01Icon,
                  onSelect: () => void addPluginFolder(),
                },
              ]),
          {
            label: t('add.mcp'),
            description: t('add.mcpLine'),
            icon: PlugSocketIcon,
            onSelect: () => setDialog('mcp'),
          },
          {
            label: t('add.skillGithub'),
            description: t('add.skillGithubLine'),
            icon: GithubIcon,
            onSelect: () => setDialog('skill'),
          },
          ...(isWeb
            ? []
            : [
                {
                  label: t('add.skillFolder'),
                  description: t('add.skillFolderLine'),
                  icon: Folder01Icon,
                  onSelect: () => void pickLocalSkillFolder(),
                },
              ]),
          {
            label: t('add.workflowGithub'),
            description: t('add.workflowGithubLine'),
            icon: Flowchart01Icon,
            onSelect: () => setDialog('workflow'),
          },
          {
            label: t('add.workflowFile'),
            description: t('add.workflowFileLine'),
            icon: File02Icon,
            onSelect: () => addWorkflowFromFile(scope),
          },
        ]}
        trigger={({ open, toggle }) => (
          <Button
            size="md"
            icon={<Icon icon={Add01Icon} size={15} />}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            {t('add.button')}
          </Button>
        )}
      />
    )
  })()

  return (
    <div className="ui-as-integrations k-mkt">
      <h1 className="ui-as-page-title">{t('page.title')}</h1>
      <p className="ui-as-page-sub">
        {!namesHosts
          ? t('page.description')
          : scope.hostId !== null
            ? t('page.descriptionOn', { host: hostName(scope.hostId) })
            : windowHost.kind === 'all'
              ? t(isMac ? 'page.descriptionAllMac' : 'page.descriptionAllComputer')
              : t(isMac ? 'page.descriptionThisMac' : 'page.descriptionThisComputer')}
      </p>
      <MarketAway>
        {/* 顶层三空间栏：Discover / Installed / Published */}
        <div className="k-v2-topbar">
          <div className="k-v2-seg" role="tablist" aria-label={t('page.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={space === 'discover'}
              data-active={space === 'discover' ? '' : undefined}
              className="k-v2-seg__btn"
              onClick={() => {
                if (space !== 'discover') setMarketplaceTab('all')
              }}
            >
              {t('v2.spaces.discover')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={space === 'installed'}
              data-active={space === 'installed' ? '' : undefined}
              className="k-v2-seg__btn"
              onClick={() => setMarketplaceTab('installed')}
            >
              <span>{t('v2.spaces.installed')}</span>
              {attention.total > 0 && (
                <span className="k-v2-badge" aria-label={t('v2.attentionCount', { count: attention.total })}>
                  {attention.total}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={space === 'published'}
              data-active={space === 'published' ? '' : undefined}
              className="k-v2-seg__btn"
              onClick={() => setMarketplaceTab('published')}
            >
              {t('v2.spaces.published')}
            </button>
          </div>
          <div className="k-v2-topbar__right">
            <HostSwitcherPill />
            <SearchField
              placeholder={
                published
                  ? t('page.searchPublished')
                  : space === 'installed'
                    ? t('v2.searchInstalled')
                    : t('page.search')
              }
              width={220}
              value={query}
              onChange={(next) => useMarketplaceStore.setState({ query: next })}
            />
            {primaryAction}
          </div>
        </div>

        {/* Discover 二级筛选栏：All / Plugins / Skills / MCP / Workflows */}
        {space === 'discover' && (
          <div className="k-v2-subbar">
            <div className="k-v2-pills" role="tablist" aria-label={t('v2.discoverFilter')}>
              {DISCOVER_TABS.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  data-active={tab === id ? '' : undefined}
                  className="k-v2-pill"
                  onClick={() => setMarketplaceTab(id)}
                >
                  {t(`page.tabs.${id}`)}
                </button>
              ))}
            </div>
            <div className="k-v2-subbar__right">
              {tab === 'skills' && skillPublishers.length > 0 && (
                <Dropdown
                  align="end"
                  items={[
                    {
                      label: t('skills.filter.allPublishers'),
                      checked: skillPublisher === 'all',
                      onSelect: () => setSkillPublisher('all'),
                    },
                    {
                      label: t('skills.filter.officialOnly'),
                      checked: skillPublisher === 'official',
                      onSelect: () => setSkillPublisher('official'),
                    },
                    ...skillPublishers.map(([publisher, official], idx) => ({
                      label: official ? `${publisher} · ${t('listing.official')}` : publisher,
                      divider: idx === 0,
                      checked: skillPublisher === publisher,
                      onSelect: () => setSkillPublisher(publisher),
                    })),
                  ]}
                  trigger={({ open, toggle }) => (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<Icon icon={FilterHorizontalIcon} size={13} />}
                      aria-expanded={open}
                      aria-haspopup="menu"
                      onClick={toggle}
                    >
                      {skillPublisher === 'all'
                        ? t('skills.filter.publisher')
                        : skillPublisher === 'official'
                          ? t('skills.filter.officialOnly')
                          : skillPublisher}
                    </Button>
                  )}
                />
              )}
              <DiscoverStatusHint />
            </div>
          </div>
        )}

        <HarnessPluginsNote />

        {published ? (
          <div key="published">
            <PublishedView query={filter} />
          </div>
        ) : space === 'installed' ? (
          <div key={`installed|${subtab}`}>
            <InstalledView
              query={filter}
              subtab={subtab}
              onSubtabChange={(next) => setMarketplaceSubtab(next)}
              onAddServer={() => setDialog('mcp')}
              onAddLocalSkill={() => void pickLocalSkillFolder()}
              onAddGithubSkill={() => setDialog('skill')}
            />
          </div>
        ) : tab === 'workflow' ? (
          <div key={`workflow|${filter}`}>
            <WorkflowTab query={filter} />
          </div>
        ) : (
          <div key={`${tab}|${filter}|${skillPublisher}`}>
            <Sections
              tab={tab}
              query={filter}
              registry={registry}
              skillPublisher={skillPublisher}
            />
          </div>
        )}

        <McpAddDialog
          open={dialog === 'mcp'}
          onOpenChange={(open) => setDialog(open ? 'mcp' : null)}
          onAdded={() => setMarketplaceTab('installed', 'mcp')}
        />
        <AddSkillDialog
          open={dialog === 'skill'}
          onOpenChange={(open) => setDialog(open ? 'skill' : null)}
        />
        <LocalSkillPreviewDialog
          folder={localSkillFolder}
          onClose={() => setLocalSkillFolder(null)}
          onAdded={() => setMarketplaceTab('installed', 'skills')}
        />
        <AddWorkflowDialog
          open={dialog === 'workflow'}
          onOpenChange={(open) => setDialog(open ? 'workflow' : null)}
        />
        <AddPluginGithubDialog
          open={dialog === 'plugin'}
          onOpenChange={(open) => setDialog(open ? 'plugin' : null)}
          install={pluginInstall}
        />
        {pluginInstall.dialogs}
      </MarketAway>
    </div>
  )
}

const PLUGINS_NOTE_KEY = 'market-harness-plugins-note'

function HarnessPluginsNote() {
  const { t } = useTranslation('marketplace')
  const [shown, setShown] = useState(() => !readJson<boolean>(PLUGINS_NOTE_KEY, false))
  useEffect(() => {
    if (!shown) return
    return () => void writeJson(PLUGINS_NOTE_KEY, true)
  }, [shown])
  if (!shown) return null
  return (
    <div className="k-mkt-notes">
      <QuietNote
        action={
          <Button size="md" variant="ghost" onClick={() => setShown(false)}>
            {t('notes.harnessPluginsDismiss')}
          </Button>
        }
      >
        {t('notes.harnessPlugins')}
      </QuietNote>
    </div>
  )
}

function Sections({
  tab,
  query,
  registry,
  skillPublisher,
}: {
  tab: MarketplaceTab
  query: string
  registry: string | null
  skillPublisher: string
}) {
  const { t } = useTranslation('marketplace')
  const src = useSources()
  const sections = useMemo(() => {
    const built = query
      ? foundSections(src, t, tab, query, registry, skillPublisher)
      : tab === 'all'
        ? allSections(src, t)
        : tab === 'skills'
          ? skillSections(src, t, skillPublisher)
          : tab === 'plugins'
            ? pluginSections(src, t)
            : [...mcpSections(src, t, null), ...communitySections(src, t, 'mcp-server')]
    return built.filter(
      (section) => section.entries.length > 0 || section.pending > 0 || section.note,
    )
  }, [src, t, tab, query, registry, skillPublisher])

  return (
    <>
      <Notes tab={tab} registry={registry} query={query} />
      {sections.length === 0 && <Empty tab={tab} query={query} />}
      {sections.map((section, i) => (
        <SectionView key={section.id} tab={tab} section={section} index={i} />
      ))}
    </>
  )
}

function SectionView({
  tab,
  section,
  index,
}: {
  tab: MarketplaceTab
  section: Section
  index: number
}) {
  const { t } = useTranslation('marketplace')
  const key = `${tab}:${section.id}`
  const { useMarketplaceStore } = useHostScope()
  const extra = useMarketplaceStore((s) => s.more[key] ?? 0)
  const more = section.more
  if (section.title === null) return <SkeletonSection rows={section.pending} />
  const count = section.entries.length
  const heading = (
    <div className="k-v2-sec-head">
      <h2 className="ui-as-int-section__title k-mkt-section-title">
        <span>{section.title}</span>
        {count > 0 && (
          <small aria-label={t('sections.count', { count })}>
            {more?.next ? t('sections.countOpen', { count }) : count}
          </small>
        )}
        {section.caption && (
          <small className="k-mkt-section-title__caption">{section.caption}</small>
        )}
      </h2>
      {section.viewAll && (
        <button type="button" className="k-v2-sec-action" onClick={section.viewAll.onClick}>
          <span>{section.viewAll.label}</span>
          <Icon icon={ArrowRight01Icon} size={13} />
        </button>
      )}
    </div>
  )
  if (section.note && section.entries.length === 0) {
    return (
      <section className="ui-as-int-section ui-as-rise" style={{ '--i': index } as CSSProperties}>
        {heading}
        {section.note}
      </section>
    )
  }
  const baseLimit = section.limit ?? SECTION_ROWS
  const visible = baseLimit + extra
  const shown = section.entries.slice(0, visible)
  const rest = section.entries.slice(visible)
  const awaited = more?.loading && rest.length === 0 && shown.length > baseLimit ? 2 : 0
  const showMore = () => {
    useMarketplaceStore.setState((s) => ({
      more: { ...s.more, [key]: (s.more[key] ?? 0) + MORE_STEP },
    }))
    if (more?.next && rest.length < MORE_STEP) more.load()
  }
  return (
    <section className="ui-as-int-section ui-as-rise" style={{ '--i': index } as CSSProperties}>
      {heading}
      <div className="ui-as-int-grid">
        {shown.map((entry, i) => (
          <EntryRow key={entry.key} entry={entry} tab={tab} fresh={i >= baseLimit} />
        ))}
        {rest.length === 0 &&
          Array.from({ length: section.pending + awaited }, (_, i) => (
            <SkeletonRow key={`pending-${i}`} />
          ))}
      </div>
      {section.note}
      {more?.error && (
        <QuietNote action={<Retry onRetry={async () => more.load()} />}>
          {t('notes.communityMore', { error: more.error })}
        </QuietNote>
      )}
      {!section.viewAll && (rest.length > 0 || (more?.next && !more.error && !awaited)) && (
        <MoreButton
          items={rest}
          open={!!more?.next}
          loading={!!more?.loading && rest.length === 0}
          onClick={showMore}
        />
      )}
    </section>
  )
}

function EntryRow({
  entry,
  tab,
  fresh,
}: {
  entry: Entry
  tab: MarketplaceTab
  fresh: boolean
}) {
  if (entry.kind === 'community') {
    return <CommunityRow item={entry.item} tab={tab} fresh={fresh} />
  }
  if (entry.kind === 'skill') {
    return <SkillRow skill={entry.skill} tab={tab} fresh={fresh} />
  }
  if (entry.kind === 'workflow') {
    return <WorkflowRow entry={entry.workflow} tab={tab} fresh={fresh} />
  }
  const server = entry.server
  const open = () => openMarketplace({ item: entry.key, tab })
  return (
    <ItemRow
      title={server.title}
      subject={serverSubject(server)}
      tag={server.official ? <OfficialBadge /> : undefined}
      meta={
        <>
          <KindTag kind="mcp" />
          {server.publisher && <Publisher name={server.publisher} />}
        </>
      }
      line={server.description || null}
      fresh={fresh}
      onOpen={open}
      end={<AddButton server={server} onOpen={open} tab={tab} />}
    />
  )
}

function Notes({
  tab,
  registry,
  query,
}: {
  tab: MarketplaceTab
  registry: string | null
  query: string
}) {
  const { t } = useTranslation('marketplace')
  const src = useSources()
  const { useMarketplaceStore } = useHostScope()
  const catalogError = useMarketplaceStore((s) => s.catalogError)
  const skillsError = useMarketplaceStore((s) => s.skillsError)
  const store = useMarketplaceStore.getState
  const scope = useHostScope()
  const workflows = useWorkflows()
  const notes: ReactNode[] = []
  const skills = tab === 'all' || tab === 'skills'
  const mcp = tab === 'all' || tab === 'mcp'
  if (skills && ((skillsError && !src.skills) || (src.skills?.error && !src.skills.repositories))) {
    notes.push(
      <QuietNote key="skills" action={<Retry onRetry={() => store().loadSkills(true)} />}>
        {t('notes.skills', { error: skillsError ?? src.skills?.error })}
      </QuietNote>,
    )
  }
  if (mcp && (catalogError || src.catalog?.error)) {
    const fetchedAt = src.catalog?.fetchedAt ?? null
    notes.push(
      <QuietNote key="catalog" action={<Retry onRetry={() => store().loadCatalog(true)} />}>
        {!src.catalog?.sections.length
          ? t('notes.catalog', { error: catalogError ?? src.catalog?.error })
          : fetchedAt === null
            ? t('catalog.stale')
            : t('catalog.staleSince', { ago: mediumAgo(fetchedAt) })}
      </QuietNote>,
    )
  }
  if (tab === 'all' && workflows.error && workflows.entries.length === 0) {
    notes.push(
      <QuietNote key="workflows" action={<Retry onRetry={() => retryWorkflows(scope)} />}>
        {t('workflow.readFailed', { error: workflows.error })}
      </QuietNote>,
    )
  }
  const community = communityScope(tab, query)
  const communityFailure = src.communityPages[communityScopeKey(community)]?.error ?? null
  if (tab !== 'installed' && communityFailure) {
    notes.push(
      <QuietNote
        key="community"
        action={<Retry onRetry={() => store().loadCommunity(community, true)} />}
      >
        {t('notes.community', { error: communityFailure })}
      </QuietNote>,
    )
  }
  const search = registry !== null && src.search?.query === registry ? src.search : null
  const searchError = search?.error ?? search?.result?.error ?? null
  if (mcp && searchError) {
    notes.push(
      <QuietNote key="search" action={<Retry onRetry={() => store().find(registry!)} />}>
        {t('notes.search', { error: searchError })}
      </QuietNote>,
    )
  }
  return notes.length > 0 ? <div className="k-mkt-notes">{notes}</div> : null
}

function Empty({ tab, query }: { tab: MarketplaceTab; query: string }) {
  const { t } = useTranslation('marketplace')
  const [title, text] = query
    ? [t('search.noneTitle'), t('search.none', { query })]
    : tab === 'skills'
      ? [t('empty.skillsTitle'), t('empty.skills')]
      : tab === 'plugins'
        ? [t('empty.pluginsTitle'), t(isWeb ? 'empty.pluginsWeb' : 'empty.plugins')]
        : [t('catalog.emptyTitle'), t('catalog.emptyText')]
  return (
    <div className="ui-as-rise ui-as-int-empty">
      <EmptyState title={title} text={text} />
    </div>
  )
}

function Retry({ onRetry }: { onRetry: () => Promise<void> }) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="md"
      variant="ghost"
      loading={busy}
      icon={<Icon icon={RefreshIcon} size={14} />}
      onClick={() => {
        setBusy(true)
        void onRetry().finally(() => setBusy(false))
      }}
    >
      {t('actions.retry')}
    </Button>
  )
}

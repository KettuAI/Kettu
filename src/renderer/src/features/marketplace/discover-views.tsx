// Discover presentation components: quiet GetPill, 3-up Featured cards, borderless 2-column
// uniform-height row grid, Skills scenario page, and relevance-ranked Search results with Best matches.

import { useListingText } from './use-item-text'
import {
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
  LaptopIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { kettuId, type CommunityItem } from '@shared/market-community'
import type { PublishKind } from '@shared/market-publish'
import { displayTitle, type CatalogServer, type CatalogSkill } from '@shared/marketplace'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { themeVariant } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import {
  buildItemPresenceCounts,
  canRunOn,
  findOtherComputerOnlyMatches,
  thingKey,
} from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { installServer, updateCommunitySkill, updateManagedSkill } from './actions'
import { LocalCatalogOffCard } from './catalog-off-card'
import { pluginListingKey, useComputerThings, workflowListingKey } from './computer-things'
import {
  MCP_CATEGORY_ORDER,
  SKILL_SCENARIO_ORDER,
  buildMcpPageModel,
  buildPluginsPageModel,
  buildSkillsPageModel,
  buildWorkflowsPageModel,
  entryDescription,
  entryFeaturedWhy,
  formatCatalogPublisher,
  formatPublisherLabel,
  inferSkillScenario,
  splitHighlightSegments,
  type CatalogSort,
  type DiscoverEntry,
  type DiscoverKind,
  type DiscoverSources,
  type McpCategory,
  searchFailedEmpty,
  type SearchBuckets,
  type SkillScenario,
} from './discover-model'
import { buildSearchKindChips, summarizeListDescription } from '@shared/marketplace-discover'
import { getVerb } from '@shared/marketplace-get'
import { settledVersion } from '@shared/marketplace-updates'
import { useBusy, useConnectFlow, useInstalling, useKeptSkill, useMatchedServer } from './hooks'
import { McpInstallDialog } from './install-dialogs'
import { MarketPageHead } from './market-rail'
import { useMarketRailContext } from './market-rail-context'
import { SearchInstalledSection } from './search-installed'
import { SearchFailed, SearchNothing } from './search-empty'
import type { InstalledSearchMatches } from './search-installed-hooks'
import { PublisherField } from './market-card'
import { asksFirst, itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { nativePluginItemKey } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { useListMemory } from './list-memory'
import { MarketPagination } from './pagination'
import { useMarketPagination } from './pagination-model'
import { applyAvailablePluginUpdate, pluginBusy } from './plugin-actions'
import { usePluginInstall, usePluginOfListing, useSourceReading } from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { needsDesktopApp } from './plugin-model'
import { requestQuickAgents } from './quick-agents'
import { useMarketplaceThemeAction } from './theme-hooks'
import { UseHerePill } from './theme-use-here'
import {
  communitySubject,
  featuredCoverArt,
  serverSubject,
  skillSubject,
  workflowSubject,
  type FeaturedCoverArt,
} from './tile-art'
import { ItemTile } from './tiles'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { useNativeInstall } from './native-install'
import { useListingWorkflow, useWorkflowStanding } from './workflow-actions'
import { kettuPublisher, workflowName } from './workflow-model'
import { WorkflowUpdateButton } from './workflows'
import { MarketCardPart, type MarketCardKind } from './item-parts'
import { catalogSkillGet, getSkill, listingSkillGet } from './skill-get'

const glideRows = pageGlide('.mx-drow:not(.mx-drow--skeleton)')
const glideMenu = pageGlide('.mx-mi', '[data-selected], :focus-visible')

const COMMUNITY_KIND_KEY: Record<
  PublishKind,
  'skill' | 'workflow' | 'plugin' | 'mcp' | 'theme' | 'avatarPack'
> = {
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  'agent-plugin': 'plugin',
  'mcp-server': 'mcp',
  theme: 'theme',
  'avatar-pack': 'avatarPack',
}

const SCENARIO_SWATCH_VAR: Record<SkillScenario, string> = {
  docs: 'var(--tile-sky)',
  frontend: 'var(--tile-pink)',
  backend: 'var(--tile-teal)',
  mobile: 'var(--tile-cyan)',
  dev: 'var(--tile-violet)',
  security: 'var(--tile-amber)',
}

const SEARCH_GROUP_ORDER: readonly Exclude<DiscoverKind, 'all'>[] = [
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'themes',
]

const KIND_PAGE_SIZE = 24
const SEARCH_GROUP_PREVIEW = 4

/** Highlights case-insensitive occurrences of `query` in `text` without altering casing. */
export function HighlightedText({ text, query }: { text: string; query?: string }) {
  if (!query?.trim()) return <>{text}</>
  const parts = splitHighlightSegments(text, query)
  return (
    <>
      {parts.map((part, idx) =>
        part.match ? (
          <mark key={idx} className="mx-mark">
            {part.text}
          </mark>
        ) : (
          <span key={idx}>{part.text}</span>
        ),
      )}
    </>
  )
}

export type GetPillState = 'install' | 'busy' | 'done' | 'update' | 'use'

/** Quiet grey action pill shared across Featured cards, Discover rows, and Best matches. */
export function GetPill({
  state,
  label,
  ariaLabel,
  disabled = false,
  onClick,
}: {
  state: GetPillState
  label: string
  ariaLabel: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="mx-get"
      data-state={state}
      disabled={state === 'busy' || disabled}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {state === 'busy' && <RingSpinner aria-hidden className="border-[1.6px] border-t-current" />}
      {state === 'done' && <Icon icon={Tick02Icon} size={13} />}
      <span>{label}</span>
    </button>
  )
}

type PresentationVariant = 'featured' | 'row' | 'hit'

interface PresentationFrameProps {
  kind: MarketCardKind
  variant: PresentationVariant
  tile: ReactNode
  cover?: FeaturedCoverArt
  name: string
  verified: boolean
  publisher: string
  kindLabel: string | null
  /** Which other computer has it, said in place of the kind while its Marketplace is shown. */
  installedOn?: string | null
  alsoCount?: number
  description: string | null
  whyText?: string | null
  query?: string
  first?: boolean
  action: ReactNode
  onOpen: () => void
}

function MetaLine({
  publisher,
  verified,
  kindLabel,
  installedOn,
  alsoCount,
}: {
  publisher: string
  verified: boolean
  kindLabel: string | null
  installedOn?: string | null
  alsoCount?: number
}) {
  const { t } = useTranslation('marketplace')
  const about = installedOn ?? kindLabel
  if (!publisher && !about && !(alsoCount && alsoCount > 0)) return null
  return (
    <>
      {publisher && <PublisherField name={publisher} verified={verified} size={12} />}
      {publisher && about && <span> · </span>}
      {about && <span title={installedOn ?? undefined}>{about}</span>}
      {alsoCount !== undefined && alsoCount > 0 && (
        <>
          {(publisher || about) && <span> · </span>}
          <span className="mk4-also">
            {t('computers.search.onYourComputers', { count: alsoCount })}
          </span>
        </>
      )}
    </>
  )
}

function FeaturedCover({
  cover,
  kindLabel,
}: {
  cover?: FeaturedCoverArt
  kindLabel: string | null
}) {
  return (
    <div className="mk4-fc__cover">
      {cover && (
        <span className="mk4-fc__glyph" aria-hidden="true">
          {cover.type === 'mark' ? (
            <svg
              width={118}
              height={118}
              viewBox={cover.mark.viewBox ?? '0 0 24 24'}
              fill="currentColor"
            >
              {cover.mark.paths.map((path) => (
                <path key={path.d} d={path.d} />
              ))}
            </svg>
          ) : (
            <Icon icon={cover.icon} size={118} />
          )}
        </span>
      )}
      {kindLabel && <span className="mk4-fc__tag">{kindLabel}</span>}
    </div>
  )
}

/** Something to add, as a row, a search hit or a featured card; a theme may draw all three. */
function EntryPresentationFrame(props: PresentationFrameProps) {
  const { kind, variant, tile, cover, name, verified, publisher, kindLabel, whyText } = props
  const { t } = useTranslation('marketplace')
  const also = props.alsoCount ?? 0
  return (
    <MarketCardPart
      place={variant === 'hit' ? 'card' : variant}
      kind={kind}
      kindName={kindLabel}
      name={name}
      publisher={publisher}
      verified={verified}
      description={summarizeListDescription(props.description)}
      also={also > 0 ? t('computers.search.onYourComputers', { count: also }) : null}
      why={whyText}
      icon={tile}
      picture={
        cover && (
          <div style={{ '--c': cover.color } as CSSProperties}>
            <FeaturedCover cover={cover} kindLabel={kindLabel} />
          </div>
        )
      }
      action={props.action}
      onOpen={props.onOpen}
    >
      <EntryDrawing {...props} />
    </MarketCardPart>
  )
}

function EntryDrawing({
  variant,
  tile,
  cover,
  name,
  verified,
  publisher,
  kindLabel,
  installedOn,
  alsoCount,
  description: rawDescription,
  whyText,
  query,
  first,
  action,
  onOpen,
}: PresentationFrameProps) {
  const description = summarizeListDescription(rawDescription)
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }

  if (variant === 'featured') {
    return (
      <article
        data-kettu-slot="marketplace-card"
        className="mk4-fc"
        style={{ '--c': cover?.color ?? 'var(--tile-slate)' } as CSSProperties}
        tabIndex={0}
        role="link"
        onClick={onOpen}
        onKeyDown={onKeyDown}
      >
        <FeaturedCover cover={cover} kindLabel={kindLabel} />
        <span className="mk4-fc__tile">{tile}</span>
        <div className="mk4-fc__body">
          <div
            className="mk4-fc__top"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {action}
          </div>
          <div className="mk4-fc__name" title={name}>
            {name}
          </div>
          {publisher && (
            <div className="mk4-fc__meta">
              <PublisherField name={publisher} verified={verified} size={12} />
            </div>
          )}
          {description && (
            <p className="mk4-fc__desc" title={description}>
              {description}
            </p>
          )}
          {whyText && (
            <div className="mk4-fc__why" title={whyText}>
              <Icon icon={InformationCircleIcon} size={13} />
              <span>{whyText}</span>
            </div>
          )}
        </div>
      </article>
    )
  }

  if (variant === 'hit') {
    return (
      <article
        data-kettu-slot="marketplace-card"
        className="mx-hit"
        tabIndex={0}
        role="link"
        onClick={onOpen}
        onKeyDown={onKeyDown}
      >
        {tile}
        <div className="mx-hit__head">
          <div className="mx-hit__name" title={name}>
            <HighlightedText text={name} query={query} />
          </div>
          <div className="mx-hit__meta">
            <MetaLine
              publisher={publisher}
              verified={verified}
              kindLabel={kindLabel}
              installedOn={installedOn}
              alsoCount={alsoCount}
            />
          </div>
        </div>
        <p className="mx-hit__desc" title={description ?? undefined}>
          {description ? <HighlightedText text={description} query={query} /> : null}
        </p>
        <div
          className="mx-hit__act"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {action}
        </div>
      </article>
    )
  }

  return (
    <div
      className="mx-drow"
      data-first={first ? 'true' : undefined}
      tabIndex={0}
      role="link"
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      {tile}
      <div className="mx-drow__text">
        <div className="mx-drow__name" title={name}>
          <HighlightedText text={name} query={query} />
        </div>
        {description && (
          <div className="mx-drow__desc" title={description}>
            <HighlightedText text={description} query={query} />
          </div>
        )}
        <div className="mx-drow__meta">
          <MetaLine
            publisher={publisher}
            verified={verified}
            kindLabel={kindLabel}
            installedOn={installedOn}
            alsoCount={alsoCount}
          />
        </div>
      </div>
      <div
        className="mx-drow__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {action}
      </div>
    </div>
  )
}

/**
 * A listing drawn as Discover draws a row of its list, at the width of one column, for a page that
 * shows how a listing will look; it can be neither opened nor focused.
 */
export function DiscoverRowPreview({
  kind,
  tile,
  name,
  publisher,
  verified = false,
  kindLabel,
  description,
}: {
  kind: PublishKind
  tile: ReactNode
  name: string
  publisher: string
  verified?: boolean
  kindLabel: string
  description: string
}) {
  return (
    <div className="mx-rowpreview" inert>
      <EntryPresentationFrame
        kind={COMMUNITY_KIND_KEY[kind]}
        variant="row"
        first
        tile={tile}
        name={name}
        verified={verified}
        publisher={publisher}
        kindLabel={kindLabel}
        description={description}
        action={null}
        onOpen={() => {}}
      />
    </div>
  )
}

function useFeaturedWhyText(entry: DiscoverEntry): string {
  const { t } = useTranslation('marketplace')
  const why = entryFeaturedWhy(entry)
  switch (why.kind) {
    case 'oauth':
      return t('featuredWhy.oauth')
    case 'mcp-remote':
      return t('featuredWhy.mcpRemote')
    case 'mcp-local':
      return t('featuredWhy.mcpLocal')
    case 'workflow':
      if (why.steps > 0 && why.waits > 0) {
        return t('featuredWhy.workflowWithApproval', { steps: why.steps })
      }
      if (why.steps > 0) {
        return t('featuredWhy.workflowSteps', { steps: why.steps })
      }
      return t('featuredWhy.workflowGeneric')
    case 'plugin-sandbox':
      return t('featuredWhy.pluginSandbox')
    case 'plugin-local':
      return t('featuredWhy.pluginLocal')
    case 'skill':
      return t('featuredWhy.skill')
    case 'theme':
      return t('featuredWhy.theme')
  }
}

function McpDiscoverItem({
  server,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  server: CatalogServer
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const matched = useMatchedServer(server.id, server.spec)
  const busy = useInstalling(server.id)
  const flow = useConnectFlow(server.id)
  const [dialogOpen, setDialogOpen] = useState(false)

  const installed = Boolean(matched && !flow?.fresh)
  const needsDialog = Boolean(oauthFlow(server.spec) || asksFirst(server.spec))
  const working = busy || Boolean(flow && flow.phase !== 'failed')

  const open = () => {
    scope.useMarketplaceStore.getState().rememberServer(server)
    if (matched && matched.id !== server.id) {
      openMarketplace({ item: keptItemKey('mcp', matched.id), tab })
    } else {
      openMarketplace({ item: itemKey({ kind: 'mcp', id: server.id }), tab })
    }
  }

  const handleInstall = () => {
    if (offline) return
    scope.useMarketplaceStore.getState().rememberServer(server)
    if (needsDialog) {
      setDialogOpen(true)
      return
    }
    void installServer(
      scope,
      server,
      'all',
      {},
      {
        changeAgents: () =>
          requestQuickAgents({ kind: 'mcp', id: server.id, hostId: scope.hostId }),
      },
    )
  }

  const subject = serverSubject(server)
  const verb = getVerb({ kind: 'mcp', signIn: oauthFlow(server.spec) !== null }, 'row')

  return (
    <>
      <EntryPresentationFrame
        kind="mcp"
        variant={variant}
        tile={<ItemTile subject={subject} />}
        cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
        name={server.title}
        verified={server.official}
        publisher={formatCatalogPublisher(server.publisher, server.id)}
        kindLabel={hideKind ? null : t('kind.mcp')}
        alsoCount={alsoCount}
        description={server.description || null}
        whyText={whyText}
        query={query}
        first={first}
        onOpen={open}
        action={
          installed ? (
            <GetPill
              state="done"
              label={t('listing.installed')}
              ariaLabel={t('mcp.openNamed', { name: server.title })}
              onClick={open}
            />
          ) : (
            <GetPill
              state={working ? 'busy' : 'install'}
              label={working ? t('row.installing') : t(`get.verb.${verb}`)}
              ariaLabel={t('row.action', { action: t(`get.verb.${verb}`), name: server.title })}
              disabled={offline}
              onClick={handleInstall}
            />
          )
        }
      />
      {needsDialog && (
        <McpInstallDialog server={server} open={dialogOpen} onOpenChange={setDialogOpen} />
      )}
    </>
  )
}

function SkillDiscoverItem({
  skill,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  skill: CatalogSkill
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const kept = useKeptSkill(skill.id)
  const keptRecord = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.id === skill.id),
  )
  const hasSkillUpdate = scope.useMarketplaceStore((s) =>
    Boolean(s.skillUpdates[skill.id]?.hasUpdate),
  )
  const busy = useBusy(busyKey('skill', skill.id))
  const sameName = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.some((x) => x.name === skill.name && x.id !== skill.id),
  )

  const title = displayTitle(skill.name)
  const verified = skill.official || skill.trust === 'official' || skill.trust === 'verified'
  const open = () => openMarketplace({ item: itemKey({ kind: 'skill', id: skill.id }), tab })

  const handleInstall = () => {
    if (offline) return
    if (sameName) {
      open()
      return
    }
    void getSkill(scope, catalogSkillGet(skill))
  }

  const subject = skillSubject(skill.name, inferSkillScenario(skill))

  return (
    <EntryPresentationFrame
      kind="skill"
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={title}
      verified={verified}
      publisher={formatCatalogPublisher(skill.publisher)}
      kindLabel={(variant !== 'featured' && skill.blocked) || (hideKind ? null : t('kind.skill'))}
      alsoCount={alsoCount}
      description={skill.description || null}
      whyText={skill.blocked ?? whyText}
      query={query}
      first={first}
      onOpen={open}
      action={
        kept ? (
          hasSkillUpdate && keptRecord ? (
            <GetPill
              state={busy ? 'busy' : 'update'}
              label={busy ? t('row.updating') : t('workflow.update.button')}
              ariaLabel={t('row.action', { action: t('workflow.update.button'), name: title })}
              disabled={offline}
              onClick={() => void updateManagedSkill(scope, keptRecord)}
            />
          ) : (
            <GetPill
              state="done"
              label={t('listing.installed')}
              ariaLabel={t('mcp.openNamed', { name: title })}
              onClick={open}
            />
          )
        ) : (
          <GetPill
            state={busy ? 'busy' : 'install'}
            label={busy ? t('row.installing') : t('row.install')}
            ariaLabel={t('row.action', { action: t('row.install'), name: title })}
            disabled={offline || Boolean(skill.blocked)}
            onClick={handleInstall}
          />
        )
      }
    />
  )
}

function WorkflowDiscoverItem({
  entry,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  entry: WireWorkflowEntry
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t, i18n } = useTranslation('marketplace')
  const name = workflowName(entry, i18n.language)
  const kettu = kettuPublisher(entry)
  const publisher = kettu
    ? 'Kettu'
    : entry.origin?.kind === 'community'
      ? formatPublisherLabel(entry.origin.handle, false)
      : t('workflow.by.you')
  const open = () => openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab })
  const { update } = useWorkflowStanding(entry)

  const subject = workflowSubject(entry)

  return (
    <EntryPresentationFrame
      kind="workflow"
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={kettu !== null}
      publisher={publisher}
      kindLabel={hideKind ? null : t('kind.workflow')}
      alsoCount={alsoCount}
      description={entryDescription(
        {
          kind: 'workflow',
          key: entry.id,
          title: name,
          subject: workflowSubject(entry),
          workflow: entry,
        },
        i18n.language,
      )}
      whyText={whyText}
      query={query}
      first={first}
      onOpen={open}
      action={
        update ? (
          <WorkflowUpdateButton entry={entry} name={name} tab={tab} size="sm" />
        ) : (
          <GetPill
            state="done"
            label={t('listing.installed')}
            ariaLabel={t('mcp.openNamed', { name })}
            onClick={open}
          />
        )
      }
    />
  )
}

function CommunityThemeCompactTile({
  item,
  installedTheme,
}: {
  item: CommunityItem
  installedTheme?: Parameters<typeof themeVariant>[0]
}) {
  const summary = item.theme
  const lightPreview =
    summary?.preview.light ??
    (installedTheme ? themeVariant(installedTheme, 'light')?.colors : undefined)
  const darkPreview =
    summary?.preview.dark ??
    (installedTheme ? themeVariant(installedTheme, 'dark')?.colors : undefined)
  return (
    <span aria-hidden className="mx-theme-tile">
      {item.themeImage ? (
        <img
          src={item.themeImage}
          alt=""
          loading="lazy"
          decoding="async"
          className="mx-theme-tile__img"
        />
      ) : (
        <ThemePreview
          light={lightPreview}
          dark={darkPreview}
          compact
          className="mx-theme-tile__swatch"
        />
      )}
    </span>
  )
}

function CommunityThemeDiscoverItem({
  item,
  tab,
  variant,
  hideKind,
  query,
  first,
  whyText,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const { name, description } = useListingText(item)
  const publisher = formatPublisherLabel(item.handle, item.official)
  // A theme follows the account to every computer, so it has no picker of computers.
  const action = useMarketplaceThemeAction(item.id, name)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const subject = communitySubject(item)

  return (
    <EntryPresentationFrame
      kind="theme"
      variant={variant}
      tile={<CommunityThemeCompactTile item={item} installedTheme={action.installed?.theme} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t('kind.theme')}
      installedOn={
        action.hostName !== null && action.installed
          ? t('themes.installedOnHost', { host: action.hostName })
          : null
      }
      description={description}
      whyText={whyText}
      query={query}
      first={first}
      onOpen={open}
      action={
        action.hostName !== null ? (
          <UseHerePill action={action} name={name} onOpen={open} />
        ) : action.inUse ? (
          <GetPill
            state="done"
            label={t('themes.inUse')}
            ariaLabel={t('mcp.openNamed', { name })}
            onClick={open}
          />
        ) : action.updateVersion ? (
          <GetPill
            state={action.busy === 'update' ? 'busy' : 'update'}
            label={action.busy === 'update' ? t('row.updating') : t('themes.update')}
            ariaLabel={t('row.action', { action: t('themes.update'), name })}
            onClick={() => void action.install({ update: true })}
          />
        ) : action.installed ? (
          <GetPill
            state={action.busy === 'use' ? 'busy' : 'use'}
            label={t('get.verb.use')}
            ariaLabel={t('row.action', { action: t('get.verb.use'), name })}
            onClick={() => void action.useTheme()}
          />
        ) : (
          <GetPill
            state={action.busy === 'install' ? 'busy' : 'install'}
            label={action.busy === 'install' ? t('row.installing') : t('get.verb.use')}
            ariaLabel={t('row.action', { action: t('get.verb.use'), name })}
            onClick={() => void action.install()}
          />
        )
      }
    />
  )
}

function CommunityDiscoverItem({
  item,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  if (item.kind === 'theme') {
    return (
      <CommunityThemeDiscoverItem
        item={item}
        tab={tab}
        variant={variant}
        hideKind={hideKind}
        query={query}
        first={first}
        whyText={whyText}
      />
    )
  }
  return (
    <CommunityNonThemeDiscoverItem
      item={item}
      tab={tab}
      variant={variant}
      hideKind={hideKind}
      alsoCount={alsoCount}
      query={query}
      first={first}
      whyText={whyText}
    />
  )
}

function CommunityNonThemeDiscoverItem({
  item,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const { name, description } = useListingText(item)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const publisher = formatPublisherLabel(item.handle, item.official)
  const kindKey = COMMUNITY_KIND_KEY[item.kind]
  const subject = communitySubject(item)

  return (
    <EntryPresentationFrame
      kind={kindKey}
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t(`kind.${kindKey}`)}
      alsoCount={alsoCount}
      description={description}
      whyText={whyText}
      query={query}
      first={first}
      onOpen={open}
      action={<CommunityPillAction item={item} name={name} tab={tab} onOpen={open} />}
    />
  )
}

function CommunityPillAction({
  item,
  name,
  tab,
  onOpen,
}: {
  item: CommunityItem
  name: string
  tab: MarketplaceTab
  onOpen: () => void
}) {
  if (item.kind === 'skill') return <CommunitySkillPill item={item} name={name} onOpen={onOpen} />
  if (item.kind === 'workflow') {
    return <CommunityWorkflowPill item={item} name={name} tab={tab} onOpen={onOpen} />
  }
  if (item.kind === 'agent-plugin') {
    return <CommunityPluginPill item={item} name={name} onOpen={onOpen} />
  }
  if (item.kind === 'mcp-server') {
    return <CommunityServerPill item={item} name={name} onOpen={onOpen} />
  }
  return null
}

function CommunitySkillPill({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const keptRecord = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptRecord ? updateFor(standing, keptRecord.version) : null
  const busy = useBusy(busyKey('skill', id))

  if (kept) {
    if (nextVer && keptRecord) {
      return (
        <GetPill
          state={busy ? 'busy' : 'update'}
          label={busy ? t('row.updating') : t('workflow.update.button')}
          ariaLabel={t('row.action', { action: t('workflow.update.button'), name })}
          disabled={offline}
          onClick={() => void updateCommunitySkill(scope, keptRecord)}
        />
      )
    }
    return (
      <GetPill
        state="done"
        label={t('listing.installed')}
        ariaLabel={t('mcp.openNamed', { name })}
        onClick={onOpen}
      />
    )
  }
  return (
    <GetPill
      state={busy ? 'busy' : 'install'}
      label={busy ? t('row.installing') : t('row.install')}
      ariaLabel={t('row.action', { action: t('row.install'), name })}
      disabled={offline}
      onClick={() => void getSkill(scope, listingSkillGet(item))}
    />
  )
}

function CommunityWorkflowPill({
  item,
  name,
  tab,
  onOpen,
}: {
  item: CommunityItem
  name: string
  tab: MarketplaceTab
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const added = useListingWorkflow(item.id)
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const busy = useBusy(busyKey('community', item.id))

  if (added) {
    const nextVer = updateFor(standing, settledVersion(added))
    if (nextVer) {
      return <WorkflowUpdateButton entry={added} name={name} tab={tab} size="sm" />
    }
    return (
      <GetPill
        state="done"
        label={t('listing.installed')}
        ariaLabel={t('mcp.openNamed', { name })}
        onClick={onOpen}
      />
    )
  }
  return (
    <GetPill
      state={busy ? 'busy' : 'install'}
      label={busy ? t('row.installing') : t('get.verb.view')}
      ariaLabel={t('row.action', { action: t('get.verb.view'), name })}
      onClick={onOpen}
    />
  )
}

function CommunityPluginPill({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const install = usePluginInstall()
  const plugin = usePluginOfListing(item.id)
  const [reviewOpen, setReviewOpen] = useState(false)
  const source = { kind: 'kettu', id: item.id } as const
  const reading = useSourceReading(source)
  const updating = useBusy(plugin ? pluginBusy(plugin.id) : '')

  if (hasMultipleComputers && needsDesktopApp(item) && chosen.desktop === false) {
    return (
      <span className="mk4-cant">
        {t('computers.notOnPlatform', { system: platformName(chosen.platform) })}
      </span>
    )
  }

  if (plugin) {
    if (plugin.held) {
      return (
        <>
          <GetPill
            state="update"
            label={t('mcp.review')}
            ariaLabel={t('row.action', { action: t('mcp.review'), name })}
            disabled={offline}
            onClick={() => setReviewOpen(true)}
          />
          {reviewOpen && (
            <PluginUpdateDialog plugin={plugin} open={reviewOpen} onOpenChange={setReviewOpen} />
          )}
        </>
      )
    }
    if (plugin.availableUpdate) {
      return (
        <>
          <GetPill
            state={updating ? 'busy' : 'update'}
            label={updating ? t('row.updating') : t('workflow.update.button')}
            ariaLabel={t('row.action', { action: t('workflow.update.button'), name })}
            disabled={offline}
            onClick={() =>
              void applyAvailablePluginUpdate(scope, plugin, () => setReviewOpen(true))
            }
          />
          {reviewOpen && (
            <PluginUpdateDialog plugin={plugin} open={reviewOpen} onOpenChange={setReviewOpen} />
          )}
        </>
      )
    }
    return (
      <GetPill
        state="done"
        label={t('listing.installed')}
        ariaLabel={t('mcp.openNamed', { name })}
        onClick={onOpen}
      />
    )
  }

  return (
    <>
      <GetPill
        state={reading ? 'busy' : 'install'}
        label={reading ? t('row.installing') : t('row.install')}
        ariaLabel={t('row.action', { action: t('row.install'), name })}
        disabled={offline}
        onClick={() =>
          void install.start(source, { meta: { publisher: item.handle, official: item.official } })
        }
      />
      {install.dialogs}
    </>
  )
}

function CommunityServerPill({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const id = kettuId(item.id)
  const keptRecord = scope.useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptRecord ? updateFor(standing, keptRecord.version) : null
  const busy = useInstalling(id)

  if (keptRecord) {
    if (nextVer) {
      return (
        <GetPill
          state={busy ? 'busy' : 'update'}
          label={busy ? t('row.updating') : t('workflow.update.button')}
          ariaLabel={t('row.action', { action: t('workflow.update.button'), name })}
          disabled={offline}
          onClick={onOpen}
        />
      )
    }
    return (
      <GetPill
        state="done"
        label={t('listing.installed')}
        ariaLabel={t('mcp.openNamed', { name })}
        onClick={onOpen}
      />
    )
  }
  return (
    <GetPill
      state={busy ? 'busy' : 'install'}
      label={busy ? t('row.installing') : t('row.install')}
      ariaLabel={t('row.action', { action: t('row.install'), name })}
      disabled={offline}
      onClick={onOpen}
    />
  )
}

function NativePluginDiscoverItem({
  plugin,
  tab,
  variant,
  hideKind,
  alsoCount,
  query,
  first,
  whyText,
}: {
  plugin: NativePluginRecord
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  alsoCount?: number
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const chosen = useChosenComputerFacts()
  const [busy, setBusy] = useState(false)
  const [guardOpen, setGuardOpen] = useState(false)
  const native = useNativeInstall(plugin, chosen.name)
  const install = native.ask
  const text = nativePluginLocaleText(plugin.manifest, locale)
  const open = () => openMarketplace({ item: nativePluginItemKey(plugin.id), tab })
  const installed = chosen.thisComputer && plugin.installState === 'installed'
  const installing =
    chosen.thisComputer &&
    (busy ||
      native.busy ||
      plugin.installState === 'downloading' ||
      plugin.installState === 'verifying')
  const hasUpdate = installed && Boolean(plugin.updateAvailable)
  const runnableOnChosen = canRunOn(chosen, {
    desktopOnly: !plugin.manifest.headless,
    platforms: plugin.manifest.platforms,
    remoteInstallable: false,
  })

  const update = async () => {
    if ((plugin.activeSessionCount ?? 0) > 0) {
      setGuardOpen(true)
      return
    }
    setBusy(true)
    try {
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('nativePlugins.toast.updated', {
          name: text.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <EntryPresentationFrame
        kind="plugin"
        variant={variant}
        tile={<NativePluginIcon id={plugin.id} size="row" />}
        cover={
          variant === 'featured'
            ? { color: 'var(--tile-sky)', type: 'glyph', icon: LaptopIcon }
            : undefined
        }
        name={text.title}
        verified={plugin.manifest.official}
        publisher={
          plugin.manifest.official ? 'Kettu' : formatCatalogPublisher(plugin.manifest.publisher)
        }
        kindLabel={hideKind ? null : t('kind.plugin')}
        alsoCount={alsoCount}
        description={text.summary ?? text.description ?? null}
        whyText={whyText}
        query={query}
        first={first}
        onOpen={open}
        action={
          !chosen.thisComputer ? (
            <span className="mk4-cant">
              {runnableOnChosen
                ? t('computers.otherNotHere.installItself', { name: chosen.name })
                : t('computers.notOnPlatform', { system: platformName(chosen.platform) })}
            </span>
          ) : installed ? (
            hasUpdate ? (
              plugin.updateDeferred ? (
                <span className="mx-deferred-pill">{t('updates.afterDisconnectShort')}</span>
              ) : (
                <GetPill
                  state={installing ? 'busy' : 'update'}
                  label={installing ? t('row.updating') : t('workflow.update.button')}
                  ariaLabel={t('row.action', {
                    action: t('workflow.update.button'),
                    name: text.title,
                  })}
                  onClick={() => void update()}
                />
              )
            ) : (
              <GetPill
                state="done"
                label={t('listing.installed')}
                ariaLabel={t('mcp.openNamed', { name: text.title })}
                onClick={open}
              />
            )
          ) : (
            <GetPill
              state={installing ? 'busy' : 'install'}
              label={installing ? t('row.installing') : t('row.install')}
              ariaLabel={t('row.action', { action: t('row.install'), name: text.title })}
              onClick={() => void install()}
            />
          )
        }
      />
      {guardOpen && (
        <NativePluginSessionGuardDialog
          plugin={plugin}
          open={guardOpen}
          onOpenChange={setGuardOpen}
        />
      )}
      {native.dialog}
    </>
  )
}

function presenceKeyOf(entry: DiscoverEntry): string | null {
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

export function DiscoverEntryItem({
  entry,
  tab,
  variant,
  hideKind = false,
  alsoCount,
  query,
  first,
}: {
  entry: DiscoverEntry
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind?: boolean
  alsoCount?: number
  query?: string
  first?: boolean
}) {
  const whyText = useFeaturedWhyText(entry)
  const resolvedWhy = variant === 'featured' ? whyText : null
  switch (entry.kind) {
    case 'mcp':
      return (
        <McpDiscoverItem
          server={entry.server}
          tab={tab}
          variant={variant}
          hideKind={hideKind}
          alsoCount={alsoCount}
          query={query}
          first={first}
          whyText={resolvedWhy}
        />
      )
    case 'skill':
      return (
        <SkillDiscoverItem
          skill={entry.skill}
          tab={tab}
          variant={variant}
          hideKind={hideKind}
          alsoCount={alsoCount}
          query={query}
          first={first}
          whyText={resolvedWhy}
        />
      )
    case 'workflow':
      return (
        <WorkflowDiscoverItem
          entry={entry.workflow}
          tab={tab}
          variant={variant}
          hideKind={hideKind}
          alsoCount={alsoCount}
          query={query}
          first={first}
          whyText={resolvedWhy}
        />
      )
    case 'community':
      return (
        <CommunityDiscoverItem
          item={entry.item}
          tab={tab}
          variant={variant}
          hideKind={hideKind}
          alsoCount={alsoCount}
          query={query}
          first={first}
          whyText={resolvedWhy}
        />
      )
    case 'native':
      return (
        <NativePluginDiscoverItem
          plugin={entry.plugin}
          tab={tab}
          variant={variant}
          hideKind={hideKind}
          alsoCount={alsoCount}
          query={query}
          first={first}
          whyText={resolvedWhy}
        />
      )
  }
}

/** 3-up Featured card grid for Discover > All. */
export function FeaturedRow({
  entries,
  pending,
  tab,
}: {
  entries: DiscoverEntry[]
  pending: number
  tab: MarketplaceTab
}) {
  return (
    <div className="mx-feat">
      {entries.map((entry) => (
        <DiscoverEntryItem key={entry.key} entry={entry} tab={tab} variant="featured" />
      ))}
      {entries.length === 0 &&
        Array.from({ length: pending }, (_, idx) => (
          <div
            key={idx}
            data-kettu-slot="marketplace-card"
            className="mk4-fc mk4-fc--skeleton"
            aria-hidden="true"
          >
            <div className="mk4-fc__cover" />
            <span className="mk4-fc__tile">
              <Skeleton className="k-mkt-skeleton__tile" />
            </span>
            <div className="mk4-fc__body">
              <div className="mk4-fc__top" />
              <Skeleton className="k-mkt-skeleton__name" />
              <Skeleton className="k-mkt-skeleton__line" style={{ marginTop: 6 }} />
              <Skeleton className="k-mkt-skeleton__line" style={{ marginTop: 10 }} />
            </div>
          </div>
        ))}
    </div>
  )
}

/** Borderless 2-column grid of uniform-height rows (row-by-row, 1-column on narrow viewports). */
export function DiscoverRowColumns({
  entries,
  pending = 0,
  tab,
  hideKind = false,
  presenceCounts,
  query,
}: {
  entries: readonly DiscoverEntry[]
  pending?: number
  tab: MarketplaceTab
  hideKind?: boolean
  presenceCounts?: ReadonlyMap<string, { total: number; otherCount: number }>
  query?: string
}) {
  if (entries.length === 0 && pending > 0) {
    return (
      <div className="mx-rows" aria-hidden="true">
        {Array.from({ length: pending }, (_, idx) => (
          <div key={idx} className="mx-drow mx-drow--skeleton">
            <Skeleton className="k-mkt-skeleton__tile" />
            <div className="mx-drow__text">
              <Skeleton className="k-mkt-skeleton__name" />
              <Skeleton className="k-mkt-skeleton__line" style={{ marginTop: 6 }} />
            </div>
          </div>
        ))}
      </div>
    )
  }

  const extraSkeletons = Math.min(pending, 6)

  return (
    <div ref={glideRows} className="mx-rows-glide">
      <div className="mx-rows">
        {entries.map((entry) => {
          const pKey = presenceCounts ? presenceKeyOf(entry) : null
          const presence = pKey ? presenceCounts?.get(pKey) : undefined
          const alsoCount = presence && presence.otherCount > 0 ? presence.total : undefined
          return (
            <DiscoverEntryItem
              key={entry.key}
              entry={entry}
              tab={tab}
              variant="row"
              hideKind={hideKind}
              alsoCount={alsoCount}
              query={query}
            />
          )
        })}
        {Array.from({ length: extraSkeletons }, (_, idx) => (
          <div key={`skel-${idx}`} className="mx-drow mx-drow--skeleton" aria-hidden="true">
            <Skeleton className="k-mkt-skeleton__tile" />
            <div className="mx-drow__text">
              <Skeleton className="k-mkt-skeleton__name" />
              <Skeleton className="k-mkt-skeleton__line" style={{ marginTop: 6 }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** Shared Popular / A–Z sort menu used in kind page headers. */
export function SortDropdown({
  sort,
  onChange,
}: {
  sort: CatalogSort
  onChange: (next: CatalogSort) => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const label = (option: CatalogSort) => t(`skillsPage.sort.${option}`)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<button type="button" className="mx-drop" aria-expanded={open} />}>
        <span>{t('skillsPage.sortLabel')}</span>
        <b>{label(sort)}</b>
        <Icon icon={ArrowDown01Icon} size={14} />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="mx-menu">
        <div ref={glideMenu} role="menu" aria-label={t('skillsPage.sortLabel')}>
          {(['popular', 'az'] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={sort === option}
              className="mx-mi"
              data-selected={sort === option || undefined}
              onClick={() => {
                onChange(option)
                setOpen(false)
              }}
            >
              <span>{label(option)}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

const NO_COMMUNITY = {}

/** Entries that are all here already, a page at a time: a list may hold several hundred. */
export function PagedRows({
  list,
  entries,
  scopeKey,
  tab,
  presenceCounts,
  query,
}: {
  list: string
  entries: readonly DiscoverEntry[]
  scopeKey: string
  tab: MarketplaceTab
  presenceCounts?: ReadonlyMap<string, { total: number; otherCount: number }>
  query?: string
}) {
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const pager = useMarketPagination({
    list,
    scopeKey,
    entries,
    totalCount: entries.length,
    totalIsOpen: false,
    hasMorePages: false,
    loadingMore: false,
    moreError: null,
    pageSize: KIND_PAGE_SIZE,
    localCount: entries.length,
    loadedCommunityCount: 0,
    communityScope: NO_COMMUNITY,
    sectionRef,
  })
  return (
    <div ref={sectionRef}>
      <DiscoverRowColumns
        entries={pager.shown}
        tab={tab}
        presenceCounts={presenceCounts}
        query={query}
      />
      <MarketPagination
        page={pager.page}
        totalPages={pager.totalPages}
        totalCount={pager.totalCount}
        totalIsOpen={false}
        hasMorePages={false}
        rangeStart={pager.rangeStart}
        rangeEnd={pager.rangeEnd}
        loading={false}
        error={null}
        onPageChange={pager.goToPage}
        onRetry={pager.retryLoad}
      />
    </div>
  )
}

/** Ends the MCP servers page: the Registry has far more, reached by searching. */
function RegistrySearchRow() {
  const { t } = useTranslation('marketplace')
  const { focusSearch } = useMarketRailContext()
  return (
    <div className="mx-tailnote">
      <Icon icon={Search01Icon} size={16} />
      <span className="mx-tailnote__text">{t('mcpPage.searchRegistry')}</span>
      <Button size="sm" variant="secondary" onClick={focusSearch}>
        {t('mcpPage.searchRegistryAction')}
      </Button>
    </div>
  )
}

/** MCP servers kind page: Sort menu, use filter chips with counts, one 2-col list, pagination. */
export function McpKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const [category, setCategory] = useListMemory<McpCategory | 'all'>('mcp.category', 'all')
  const [sort, setSort] = useListMemory<CatalogSort>('mcp.sort', 'popular')

  const model = useMemo(
    () => buildMcpPageModel(src, { category, sort }, i18n.language),
    [src, category, sort, i18n.language],
  )
  const pager = useMarketPagination({
    list: 'mcp',
    scopeKey: `${category}|${sort}`,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
    nextCursor: model.nextCursor,
    needsFullBuffer: model.needsFullBuffer,
    loadingMore: model.loadingMore,
    moreError: model.moreError,
    pageSize: KIND_PAGE_SIZE,
    localCount: model.localCount,
    loadedCommunityCount: model.loadedCommunityCount,
    communityScope: model.communityScope,
    sectionRef,
  })
  const allOpen = category === 'all' && model.totalIsOpen

  return (
    <>
      <MarketPageHead
        title={t('sections.mcp')}
        subtitle={t('kindIntro.mcp')}
        end={<SortDropdown sort={sort} onChange={setSort} />}
      />

      <div
        className="mx-filters"
        style={{ marginTop: 20 }}
        role="group"
        aria-label={t('mcpPage.categoriesLabel')}
      >
        <button
          type="button"
          className="mx-fchip"
          aria-pressed={category === 'all'}
          onClick={() => setCategory('all')}
        >
          <span>{t('page.tabs.all')}</span>
          <small>
            {allOpen
              ? t('sections.countOpen', { count: model.categoryCounts.all })
              : model.categoryCounts.all}
          </small>
        </button>
        {MCP_CATEGORY_ORDER.map((id) => {
          const count = model.categoryCounts[id]
          if (count === 0 && category !== id) return null
          return (
            <button
              key={id}
              type="button"
              className="mx-fchip"
              aria-pressed={category === id}
              onClick={() => setCategory(id)}
            >
              <span>{t(`mcpPage.categories.${id}`)}</span>
              <small>
                {model.hasMorePages && count > 0 ? t('sections.countOpen', { count }) : count}
              </small>
            </button>
          )
        })}
      </div>

      {!model.pending && !pager.pageLoading && model.entries.length === 0 ? (
        <div className="ui-as-rise ui-as-int-empty">
          <EmptyState title={t('catalog.emptyTitle')} text={t('catalog.emptyText')} />
        </div>
      ) : (
        <section ref={sectionRef} className="mx-dsec" style={{ marginTop: 22 }}>
          <DiscoverRowColumns
            entries={pager.shown}
            pending={model.pending ? 6 : pager.pendingSlots}
            tab="mcp"
          />
          {!model.pending && (
            <MarketPagination
              page={pager.page}
              totalPages={pager.totalPages}
              totalCount={pager.totalCount}
              totalIsOpen={pager.totalIsOpen}
              hasMorePages={pager.hasMorePages}
              rangeStart={pager.rangeStart}
              rangeEnd={pager.rangeEnd}
              loading={pager.pageLoading}
              error={pager.moreError}
              onPageChange={pager.goToPage}
              onRetry={pager.retryLoad}
            />
          )}
        </section>
      )}

      {!model.pending && <RegistrySearchRow />}
    </>
  )
}

/** Plugins kind page: one unified 2-column list with Sort and numbered pagination. */
export function PluginsKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const catalogOff = useMarketplaceCatalogOffHere()
  const [sort, setSort] = useListMemory<CatalogSort>('plugins.sort', 'popular')

  const model = buildPluginsPageModel(src, { sort }, i18n.language)
  const pager = useMarketPagination({
    list: 'plugins',
    scopeKey: sort,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
    nextCursor: model.nextCursor,
    needsFullBuffer: model.needsFullBuffer,
    loadingMore: model.loadingMore,
    moreError: model.moreError,
    pageSize: KIND_PAGE_SIZE,
    localCount: model.localCount,
    loadedCommunityCount: model.loadedCommunityCount,
    communityScope: model.communityScope,
    sectionRef,
  })

  return (
    <>
      <MarketPageHead
        title={t('page.tabs.plugins')}
        subtitle={t('kindIntro.plugins')}
        end={
          catalogOff && !model.pending && model.entries.length === 0 ? undefined : (
            <SortDropdown sort={sort} onChange={setSort} />
          )
        }
      />

      {!model.pending && !pager.pageLoading && model.entries.length === 0 ? (
        catalogOff ? (
          <LocalCatalogOffCard />
        ) : (
          <div className="ui-as-rise ui-as-int-empty">
            <EmptyState
              title={t('empty.pluginsTitle')}
              text={t(isWeb ? 'empty.pluginsWeb' : 'empty.plugins')}
            />
          </div>
        )
      ) : (
        <>
          {catalogOff && <LocalCatalogOffCard />}
          <section ref={sectionRef} className="mx-dsec" style={{ marginTop: 22 }}>
            <DiscoverRowColumns
              entries={pager.shown}
              pending={model.pending ? 6 : pager.pendingSlots}
              tab="plugins"
            />
            {!model.pending && (
              <MarketPagination
                page={pager.page}
                totalPages={pager.totalPages}
                totalCount={pager.totalCount}
                totalIsOpen={pager.totalIsOpen}
                hasMorePages={pager.hasMorePages}
                rangeStart={pager.rangeStart}
                rangeEnd={pager.rangeEnd}
                loading={pager.pageLoading}
                error={pager.moreError}
                onPageChange={pager.goToPage}
                onRetry={pager.retryLoad}
              />
            )}
          </section>
        </>
      )}
    </>
  )
}

/** Workflows kind page: one unified 2-column list with Sort and numbered pagination. */
export function WorkflowsKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const catalogOff = useMarketplaceCatalogOffHere()
  const [sort, setSort] = useListMemory<CatalogSort>('workflow.sort', 'popular')

  const model = buildWorkflowsPageModel(src, { sort }, i18n.language)
  const pager = useMarketPagination({
    list: 'workflow',
    scopeKey: sort,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
    nextCursor: model.nextCursor,
    needsFullBuffer: model.needsFullBuffer,
    loadingMore: model.loadingMore,
    moreError: model.moreError,
    pageSize: KIND_PAGE_SIZE,
    localCount: model.localCount,
    loadedCommunityCount: model.loadedCommunityCount,
    communityScope: model.communityScope,
    sectionRef,
  })

  return (
    <>
      <MarketPageHead
        title={t('page.tabs.workflow')}
        subtitle={t('redesign.workflows.intro')}
        end={
          catalogOff && !model.pending && model.entries.length === 0 ? undefined : (
            <SortDropdown sort={sort} onChange={setSort} />
          )
        }
      />

      {!model.pending && !pager.pageLoading && model.entries.length === 0 ? (
        catalogOff ? (
          <LocalCatalogOffCard />
        ) : (
          <div className="ui-as-rise ui-as-int-empty">
            <EmptyState title={t('page.tabs.workflow')} text={t('workflow.communityEmpty')} />
          </div>
        )
      ) : (
        <>
          {catalogOff && <LocalCatalogOffCard />}
          <section ref={sectionRef} className="mx-dsec" style={{ marginTop: 22 }}>
            <DiscoverRowColumns
              entries={pager.shown}
              pending={model.pending ? 6 : pager.pendingSlots}
              tab="workflow"
            />
            {!model.pending && (
              <MarketPagination
                page={pager.page}
                totalPages={pager.totalPages}
                totalCount={pager.totalCount}
                totalIsOpen={pager.totalIsOpen}
                hasMorePages={pager.hasMorePages}
                rangeStart={pager.rangeStart}
                rangeEnd={pager.rangeEnd}
                loading={pager.pageLoading}
                error={pager.moreError}
                onPageChange={pager.goToPage}
                onRetry={pager.retryLoad}
              />
            )}
          </section>
        </>
      )}
    </>
  )
}

/** Skills kind page: title + intro, Publisher/Sort dropdowns, 6 scenario chips, 2-col rows, pagination. */
export function SkillsKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const [scenario, setScenario] = useListMemory<SkillScenario | 'all'>('skills.scenario', 'all')
  const [publisher, setPublisher] = useListMemory<string>('skills.publisher', 'all')
  const [sort, setSort] = useListMemory<CatalogSort>('skills.sort', 'popular')
  const [pubOpen, setPubOpen] = useState(false)

  const model = useMemo(
    () => buildSkillsPageModel(src, { scenario, publisher, sort }, i18n.language),
    [src, scenario, publisher, sort, i18n.language],
  )
  const pager = useMarketPagination({
    list: 'skills',
    scopeKey: `${scenario}|${publisher}|${sort}`,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
    nextCursor: model.nextCursor,
    needsFullBuffer: model.needsFullBuffer,
    loadingMore: model.loadingMore,
    moreError: model.moreError,
    pageSize: KIND_PAGE_SIZE,
    localCount: model.localCount,
    loadedCommunityCount: model.loadedCommunityCount,
    communityScope: model.communityScope,
    sectionRef,
  })

  const selectPublisher = (next: string) => {
    setPublisher(next)
    setPubOpen(false)
  }

  const scenarioLabel = (id: SkillScenario | 'all'): string =>
    id === 'all' ? t('skillsPage.scenarios.all') : t(`skillsPage.scenarios.${id}`)

  const headingLabel =
    scenario === 'all' ? t('skillsPage.allSkillsHeading') : scenarioLabel(scenario)
  const allChipOpen =
    publisher === 'all' ? model.totalIsOpen && scenario === 'all' : model.hasMorePages

  return (
    <>
      <MarketPageHead
        title={t('page.tabs.skills')}
        subtitle={t('skillsPage.intro')}
        end={
          <>
            <Popover open={pubOpen} onOpenChange={setPubOpen}>
              <PopoverTrigger
                render={<button type="button" className="mx-drop" aria-expanded={pubOpen} />}
              >
                <span>{t('skillsPage.publisherLabel')}</span>
                <b>{publisher === 'all' ? t('page.tabs.all') : publisher}</b>
                <Icon icon={ArrowDown01Icon} size={14} />
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={6} className="mx-menu">
                <div ref={glideMenu} role="menu" aria-label={t('skillsPage.publisherLabel')}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={publisher === 'all'}
                    className="mx-mi"
                    data-selected={publisher === 'all' || undefined}
                    onClick={() => selectPublisher('all')}
                  >
                    <span>{t('page.tabs.all')}</span>
                  </button>
                  {model.publishers.map((item) => (
                    <button
                      key={item.name}
                      type="button"
                      role="menuitemradio"
                      aria-checked={publisher === item.name}
                      className="mx-mi"
                      data-selected={publisher === item.name || undefined}
                      onClick={() => selectPublisher(item.name)}
                    >
                      <span>{item.name}</span>
                      <span className="mx-mi__badge">{item.count}</span>
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>

            <SortDropdown sort={sort} onChange={setSort} />
          </>
        }
      />

      <div
        className="mx-filters"
        style={{ marginTop: 20 }}
        role="group"
        aria-label={t('skillsPage.scenariosLabel')}
      >
        <button
          type="button"
          className="mx-fchip"
          aria-pressed={scenario === 'all'}
          onClick={() => setScenario('all')}
        >
          <span>{t('page.tabs.all')}</span>
          <small>
            {allChipOpen
              ? t('sections.countOpen', { count: model.scenarioCounts.all })
              : model.scenarioCounts.all}
          </small>
        </button>
        {SKILL_SCENARIO_ORDER.map((id) => {
          const count = model.scenarioCounts[id]
          if (count === 0 && scenario !== id) return null
          return (
            <button
              key={id}
              type="button"
              className="mx-fchip"
              aria-pressed={scenario === id}
              onClick={() => setScenario(id)}
            >
              <span
                className="mx-fchip__sw"
                style={{ background: SCENARIO_SWATCH_VAR[id] }}
                aria-hidden="true"
              />
              <span>{scenarioLabel(id)}</span>
              <small>
                {model.hasMorePages && count > 0 ? t('sections.countOpen', { count }) : count}
              </small>
            </button>
          )
        })}
      </div>

      {!model.pending && !pager.pageLoading && model.entries.length === 0 ? (
        <div className="ui-as-rise ui-as-int-empty">
          <EmptyState title={t('empty.skillsTitle')} text={t('empty.skills')} />
        </div>
      ) : (
        <section ref={sectionRef} className="mx-dsec" style={{ marginTop: 22 }}>
          <div className="mx-sechead">
            <h2>{headingLabel}</h2>
            {!model.pending && (
              <span className="mx-sechead__n">
                {model.totalIsOpen
                  ? t('sections.countOpen', { count: model.totalCount })
                  : model.totalCount}
              </span>
            )}
          </div>
          <DiscoverRowColumns
            entries={pager.shown}
            pending={model.pending ? 6 : pager.pendingSlots}
            tab="skills"
          />
          {!model.pending && (
            <MarketPagination
              page={pager.page}
              totalPages={pager.totalPages}
              totalCount={pager.totalCount}
              totalIsOpen={pager.totalIsOpen}
              hasMorePages={pager.hasMorePages}
              rangeStart={pager.rangeStart}
              rangeEnd={pager.rangeEnd}
              loading={pager.pageLoading}
              error={pager.moreError}
              onPageChange={pager.goToPage}
              onRetry={pager.retryLoad}
            />
          )}
        </section>
      )}
    </>
  )
}

/** Relevance-ranked search results: Installed first, then Best matches (3 cards) + per-kind groups + closing tail note. */
export function DiscoverSearchView({
  query,
  buckets,
  installedMatches,
  onOpenAddGithub,
}: {
  query: string
  buckets: SearchBuckets
  installedMatches: InstalledSearchMatches
  onOpenAddGithub: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const { computers, things } = useComputerThings(hasMultipleComputers)
  const [selected, setSelected] = useListMemory<{ q: string; kind: DiscoverKind }>('search.kind', {
    q: query,
    kind: 'all',
  })
  const kind: DiscoverKind = selected.q === query ? selected.kind : 'all'
  const setKind = (next: DiscoverKind) => setSelected({ q: query, kind: next })

  const loadMoreCommunity = () => {
    if (!buckets.communityScope || buckets.loadingMore) return
    void useMarketplaceStore.getState().loadMoreCommunity(buckets.communityScope)
  }

  const presenceCounts = useMemo(
    () =>
      hasMultipleComputers ? buildItemPresenceCounts(computers, things, chosen.id) : undefined,
    [hasMultipleComputers, computers, things, chosen.id],
  )

  const marketplaceKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const entry of buckets.all) {
      const k = presenceKeyOf(entry)
      if (k) keys.add(k)
    }
    return keys
  }, [buckets.all])

  const otherOnlyMatches = useMemo(
    () =>
      hasMultipleComputers
        ? findOtherComputerOnlyMatches({
            query,
            chosenId: chosen.id,
            computers,
            thingsByComputer: things,
            marketplaceKeys,
          })
        : [],
    [hasMultipleComputers, query, chosen.id, computers, things, marketplaceKeys],
  )

  const { effectiveKind, chips } = buildSearchKindChips({
    counts: buckets.counts,
    installedCounts: installedMatches.counts,
    selectedKind: kind,
    hasMorePages: buckets.hasMorePages,
  })
  const kindTitle = (id: Exclude<DiscoverKind, 'all'>): string =>
    id === 'mcp' ? t('sections.mcp') : t(`page.tabs.${id}`)

  const activeEntries = effectiveKind === 'all' ? buckets.all : buckets.byKind[effectiveKind]
  const visibleInstalledCount =
    effectiveKind === 'all' ? installedMatches.total : installedMatches.counts[effectiveKind]

  const formatCount = (count: number, open: boolean): string | number =>
    open ? t('sections.countOpen', { count }) : count

  const subtitle: ReactNode = (() => {
    const total = buckets.counts.all
    const totalDisplay = formatCount(total, buckets.hasMorePages)
    const installed = installedMatches.total
    if ((total > 0 || buckets.hasMorePages) && installed > 0) {
      return t('search.resultsSubtitleWithInstalled', { total: totalDisplay, installed })
    }
    if (total > 0 || buckets.hasMorePages) {
      return t('search.resultsSubtitle', { total: totalDisplay })
    }
    if (installed > 0) return t('search.installedOnlySubtitle', { installed })
    return undefined
  })()

  // Says where it looked too, since the Registry takes no short query and may not answer.
  const noneText = (() => {
    if (effectiveKind === 'all' || effectiveKind === 'mcp') {
      if (buckets.registry === 'searched') return t('search.searchedRegistry')
      if (buckets.registry === 'short') return t('search.searchedShort')
      if (buckets.registry === 'failed') return t('search.searchedFailed')
    }
    return t('search.searchedMarketplace')
  })()

  const hasAnyMatches =
    buckets.counts.all > 0 ||
    installedMatches.total > 0 ||
    buckets.hasMorePages ||
    buckets.loadingMore ||
    Boolean(buckets.moreError)
  const primaryOtherMatch =
    otherOnlyMatches.find((match) => match.hostOnline) ?? otherOnlyMatches[0] ?? null

  return (
    <>
      <MarketPageHead title={t('search.resultsTitle', { query })} subtitle={subtitle} />

      {hasAnyMatches && (
        <div
          className="mk4-filters"
          style={{ marginTop: 18 }}
          role="group"
          aria-label={t('page.search')}
        >
          {chips.map((chip) => (
            <button
              key={chip.kind}
              type="button"
              className="mx-fchip"
              aria-pressed={chip.selected}
              onClick={() => setKind(chip.kind)}
            >
              <span>{chip.kind === 'all' ? t('page.tabs.all') : kindTitle(chip.kind)}</span>
              <small>{formatCount(chip.count, chip.open)}</small>
            </button>
          ))}
        </div>
      )}

      <SearchInstalledSection query={query} kind={effectiveKind} matches={installedMatches} />

      {activeEntries.length === 0 && buckets.pending ? (
        <section className="mx-dsec">
          <FeaturedRow entries={[]} pending={3} tab={effectiveKind} />
        </section>
      ) : activeEntries.length === 0 && visibleInstalledCount === 0 ? (
        <div className="ui-as-rise ui-as-int-empty">
          {searchFailedEmpty(buckets, installedMatches.total) ? (
            <SearchFailed query={query} buckets={buckets} />
          ) : buckets.hasMorePages ? (
            <EmptyState
              title={t('search.noneLoadedYetTitle')}
              text={
                effectiveKind === 'all'
                  ? t('search.noneLoadedYetAll', { query })
                  : t('search.noneLoadedYet', { kind: kindTitle(effectiveKind), query })
              }
            />
          ) : (
            <SearchNothing title={t('search.noneTitle', { query })} text={noneText} />
          )}
        </div>
      ) : activeEntries.length === 0 ? null : effectiveKind === 'all' ? (
        <>
          {buckets.bestMatches.length > 0 && (
            <section className="mx-dsec" style={{ marginTop: 26 }}>
              <div className="mx-sechead">
                <h2>{t('search.bestMatches')}</h2>
              </div>
              <div className="mx-best">
                {buckets.bestMatches.map((entry) => {
                  const pKey = presenceCounts ? presenceKeyOf(entry) : null
                  const presence = pKey ? presenceCounts?.get(pKey) : undefined
                  const alsoCount = presence && presence.otherCount > 0 ? presence.total : undefined
                  return (
                    <DiscoverEntryItem
                      key={entry.key}
                      entry={entry}
                      tab="all"
                      variant="hit"
                      alsoCount={alsoCount}
                      query={query}
                    />
                  )
                })}
              </div>
            </section>
          )}

          {SEARCH_GROUP_ORDER.map((groupKind) => {
            const entries = buckets.remainingByKind[groupKind]
            if (entries.length === 0) return null
            const totalForKind = buckets.counts[groupKind]
            const totalDisplay = formatCount(totalForKind, buckets.hasMorePages && totalForKind > 0)
            const showAllBtn =
              entries.length > SEARCH_GROUP_PREVIEW || entries.length < totalForKind
            const preview = entries.slice(0, SEARCH_GROUP_PREVIEW)
            return (
              <section key={groupKind} className="mx-dsec">
                <div className="mx-sechead">
                  <h2>{kindTitle(groupKind)}</h2>
                  <span className="mx-sechead__n">{totalDisplay}</span>
                  {showAllBtn && (
                    <div className="mx-sechead__end">
                      <button type="button" className="mx-more" onClick={() => setKind(groupKind)}>
                        <span>{t('search.showAllCount', { count: totalDisplay })}</span>
                        <Icon icon={ArrowRight01Icon} size={14} />
                      </button>
                    </div>
                  )}
                </div>
                <DiscoverRowColumns
                  entries={preview}
                  tab={groupKind}
                  presenceCounts={presenceCounts}
                  query={query}
                />
              </section>
            )
          })}
        </>
      ) : (
        <section className="mx-dsec">
          <div className="mx-sechead">
            <h2>{kindTitle(effectiveKind)}</h2>
            <span className="mx-sechead__n">
              {formatCount(activeEntries.length, buckets.hasMorePages && activeEntries.length > 0)}
            </span>
          </div>
          <PagedRows
            list="search"
            entries={activeEntries}
            scopeKey={`${effectiveKind}|${query}`}
            tab={effectiveKind}
            presenceCounts={presenceCounts}
            query={query}
          />
        </section>
      )}

      {buckets.communityScope && buckets.moreError ? (
        <div className="mx-pager-wrap">
          <div className="mx-pager-error" role="status">
            <span>{t('notes.communityMore', { error: buckets.moreError })}</span>
            <Button
              size="sm"
              variant="secondary"
              loading={buckets.loadingMore}
              disabled={buckets.loadingMore}
              onClick={loadMoreCommunity}
            >
              {t('pagination.retry')}
            </Button>
          </div>
        </div>
      ) : buckets.communityScope && buckets.hasMorePages ? (
        <div className="mx-loadmore">
          <Button
            size="sm"
            variant="secondary"
            loading={buckets.loadingMore}
            disabled={buckets.loadingMore}
            onClick={loadMoreCommunity}
          >
            {t('more.load')}
          </Button>
        </div>
      ) : null}

      {primaryOtherMatch && (
        <p className="mk4-note">
          <Icon icon={InformationCircleIcon} size={15} />
          <span>
            {otherOnlyMatches.length === 1
              ? t('computers.search.otherOnlyOne', {
                  item: primaryOtherMatch.thingName,
                  computer: primaryOtherMatch.hostName,
                })
              : t('computers.search.otherOnlyMany', {
                  count: otherOnlyMatches.length,
                  item: primaryOtherMatch.thingName,
                  computer: primaryOtherMatch.hostName,
                })}{' '}
            {primaryOtherMatch.hostOnline && (
              <button
                type="button"
                className="mk4-note__link"
                onClick={() => selectHost(primaryOtherMatch.hostId)}
              >
                {t('computers.search.switchToSee', { computer: primaryOtherMatch.hostName })}
              </button>
            )}
          </span>
        </p>
      )}

      <div className="mx-tailnote">
        <Icon icon={InformationCircleIcon} size={16} />
        <span className="mx-tailnote__text">{t('search.tailNote')}</span>
        <Button
          size="sm"
          variant="secondary"
          icon={<Icon icon={Add01Icon} size={14} />}
          onClick={onOpenAddGithub}
        >
          {t('search.addFromGithub')}
        </Button>
      </div>
    </>
  )
}

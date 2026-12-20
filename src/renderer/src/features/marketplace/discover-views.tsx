// Discover presentation components: quiet GetPill, 3-up Featured cards, borderless 2-column
// uniform-height row grid, Skills scenario page, and relevance-ranked Search results with Best matches.

import { useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
  LaptopIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  communityDescription,
  communityName,
  kettuId,
  mergeCommunityLocales,
  pluginContentsLocales,
  type CommunityItem,
} from '@shared/market-community'
import type { PublishKind } from '@shared/market-publish'
import { displayTitle, type CatalogServer, type CatalogSkill } from '@shared/marketplace'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { themeVariant } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { thingKey } from '@shared/marketplace-computers'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { installServer, installSkill, updateCommunitySkill, updateManagedSkill } from './actions'
import { LocalCatalogOffCard } from './catalog-off-card'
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
  type SearchBuckets,
  type SkillScenario,
} from './discover-model'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { useBusy, useConnectFlow, useInstalling, useKeptSkill, useMatchedServer } from './hooks'
import { McpInstallDialog } from './install-dialogs'
import { MarketPageHead } from './market-rail'
import { SearchInstalledSection } from './search-installed'
import type { InstalledSearchMatches } from './search-installed-hooks'
import { PublisherField } from './market-card'
import { asksFirst, itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import {
  runBatchHostInstall,
  useMarketplaceScopeInfo,
  useMultiHostMcpStatus,
  useMultiHostPluginStatus,
  useMultiHostSkillStatus,
  useMultiHostWorkflowStatus,
} from './multi-host'
import { MultiHostInstallAction } from './multi-host-ui'
import { nativePluginItemKey } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { MarketPagination } from './pagination'
import { useMarketPagination } from './pagination-model'
import { applyAvailablePluginUpdate, pluginBusy } from './plugin-actions'
import {
  installOnComputers,
  usePluginInstall,
  usePluginOfListing,
  useSourceReading,
} from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { requestQuickAgents } from './quick-agents'
import { useMarketplaceThemeAction } from './theme-hooks'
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
import { addCommunityWorkflow, useListingWorkflow, useWorkflowStanding } from './workflow-actions'
import {
  communityWorkflowDescription,
  communityWorkflowName,
  kettuPublisher,
  workflowName,
} from './workflow-model'
import { WorkflowUpdateButton } from './workflows'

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
  onClick,
}: {
  state: GetPillState
  label: string
  ariaLabel: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="mx-get"
      data-state={state}
      disabled={state === 'busy'}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {state === 'busy' && <span className="mx-get__spin" aria-hidden="true" />}
      {state === 'done' && <Icon icon={Tick02Icon} size={13} />}
      <span>{label}</span>
    </button>
  )
}

type PresentationVariant = 'featured' | 'row' | 'hit'

interface PresentationFrameProps {
  variant: PresentationVariant
  tile: ReactNode
  cover?: FeaturedCoverArt
  name: string
  verified: boolean
  publisher: string
  kindLabel: string | null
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
}: {
  publisher: string
  verified: boolean
  kindLabel: string | null
}) {
  if (!publisher && !kindLabel) return null
  return (
    <>
      {publisher && <PublisherField name={publisher} verified={verified} size={12} />}
      {publisher && kindLabel && <span> · </span>}
      {kindLabel && <span>{kindLabel}</span>}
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

function EntryPresentationFrame({
  variant,
  tile,
  cover,
  name,
  verified,
  publisher,
  kindLabel,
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
      <article className="mx-hit" tabIndex={0} role="link" onClick={onOpen} onKeyDown={onKeyDown}>
        {tile}
        <div className="mx-hit__head">
          <div className="mx-hit__name" title={name}>
            <HighlightedText text={name} query={query} />
          </div>
          <div className="mx-hit__meta">
            <MetaLine publisher={publisher} verified={verified} kindLabel={kindLabel} />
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
          <MetaLine publisher={publisher} verified={verified} kindLabel={kindLabel} />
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
  tile,
  name,
  publisher,
  verified = false,
  kindLabel,
  description,
}: {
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
  query,
  first,
  whyText,
}: {
  server: CatalogServer
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const matched = useMatchedServer(server.id, server.spec)
  const busy = useInstalling(server.id)
  const flow = useConnectFlow(server.id)
  const multi = useMultiHostMcpStatus(server.id, server.spec, isMultiHost)
  const [dialogTarget, setDialogTarget] = useState<{
    open: boolean
    hostIds: (string | null)[]
  }>({ open: false, hostIds: [] })

  const installed = Boolean(matched && !flow?.fresh)
  const needsDialog = Boolean(oauthFlow(server.spec) || asksFirst(server.spec))
  const working = busy || Boolean(flow && flow.phase !== 'failed')

  const open = () => {
    if (!isMultiHost && matched && matched.id !== server.id) {
      openMarketplace({ item: keptItemKey('mcp', matched.id), tab })
    } else {
      openMarketplace({ item: itemKey({ kind: 'mcp', id: server.id }), tab })
    }
  }

  const installOn = (targetHostId: string | null) => {
    if (needsDialog) {
      setDialogTarget({ open: true, hostIds: [targetHostId] })
      return
    }
    const targetScope = scopeOfHost(targetHostId)
    void installServer(
      targetScope,
      server,
      'all',
      {},
      {
        changeAgents: () =>
          requestQuickAgents({ kind: 'mcp', id: server.id, hostId: targetHostId }),
      },
    )
  }

  const installAllOnline = (hostIds: (string | null)[]) => {
    if (needsDialog) {
      setDialogTarget({ open: true, hostIds })
      return
    }
    void runBatchHostInstall(
      server.title,
      targetHosts,
      hostIds,
      (targetScope, _host, fail) =>
        installServer(
          targetScope,
          server,
          'all',
          {},
          {
            silentToast: true,
            silentError: true,
            onError: fail,
          },
        ),
      { key: thingKey('mcp', server.id), kind: 'mcp' },
    )
  }

  const subject = serverSubject(server)

  return (
    <>
      <EntryPresentationFrame
        variant={variant}
        tile={<ItemTile subject={subject} />}
        cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
        name={server.title}
        verified={server.official}
        publisher={formatCatalogPublisher(server.publisher, server.id)}
        kindLabel={hideKind ? null : t('kind.mcp')}
        description={server.description || null}
        whyText={whyText}
        query={query}
        first={first}
        onOpen={open}
        action={
          isMultiHost ? (
            <MultiHostInstallAction
              itemName={server.title}
              summary={multi.summary}
              busy={multi.busy}
              onInstallHost={installOn}
              onInstallAllOnline={installAllOnline}
              onOpen={open}
            />
          ) : installed ? (
            <GetPill
              state="done"
              label={t('listing.installed')}
              ariaLabel={t('mcp.openNamed', { name: server.title })}
              onClick={open}
            />
          ) : (
            <GetPill
              state={working ? 'busy' : 'install'}
              label={working ? t('row.installing') : t('row.install')}
              ariaLabel={t('row.action', { action: t('row.install'), name: server.title })}
              onClick={() => installOn(scope.hostId)}
            />
          )
        }
      />
      {needsDialog && (
        <McpInstallDialog
          server={server}
          initialHostIds={dialogTarget.hostIds}
          open={dialogTarget.open}
          onOpenChange={(openNext) => setDialogTarget((prev) => ({ ...prev, open: openNext }))}
        />
      )}
    </>
  )
}

function SkillDiscoverItem({
  skill,
  tab,
  variant,
  hideKind,
  query,
  first,
  whyText,
}: {
  skill: CatalogSkill
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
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
  const multi = useMultiHostSkillStatus(skill.id, skill.name, isMultiHost)

  const title = displayTitle(skill.name)
  const verified = skill.official || skill.trust === 'official' || skill.trust === 'verified'
  const open = () => openMarketplace({ item: itemKey({ kind: 'skill', id: skill.id }), tab })

  const handleInstall = () => {
    if (sameName) {
      open()
      return
    }
    void installSkill(scope, { kind: 'catalog', id: skill.id }, 'all', skill.id, {
      changeAgents: (installedId) =>
        requestQuickAgents({ kind: 'skill', id: installedId, hostId: scope.hostId }),
    })
  }

  const handleMultiInstallHost = (targetHostId: string | null) => {
    const targetScope = scopeOfHost(targetHostId)
    void installSkill(targetScope, { kind: 'catalog', id: skill.id }, 'all', skill.id, {
      changeAgents: (installedId) =>
        requestQuickAgents({ kind: 'skill', id: installedId, hostId: targetHostId }),
    })
  }

  const handleMultiInstallAll = (hostIds: (string | null)[]) => {
    void runBatchHostInstall(
      title,
      targetHosts,
      hostIds,
      (targetScope, _host, fail) =>
        installSkill(targetScope, { kind: 'catalog', id: skill.id }, 'all', skill.id, {
          silentToast: true,
          silentError: true,
          onError: fail,
        }),
      { key: thingKey('skills', skill.id), kind: 'skills' },
    )
  }

  const subject = skillSubject(skill.name, inferSkillScenario(skill))

  return (
    <EntryPresentationFrame
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={title}
      verified={verified}
      publisher={formatCatalogPublisher(skill.publisher)}
      kindLabel={hideKind ? null : t('kind.skill')}
      description={skill.description || null}
      whyText={whyText}
      query={query}
      first={first}
      onOpen={open}
      action={
        isMultiHost ? (
          <MultiHostInstallAction
            itemName={title}
            summary={multi.summary}
            busy={multi.busy}
            hostReason={(hostId) => {
              const clash = multi.conflictNameForHost(hostId)
              return clash ? t('multiHost.detail.nameTaken', { name: clash }) : null
            }}
            onInstallHost={handleMultiInstallHost}
            onInstallAllOnline={handleMultiInstallAll}
            onOpen={open}
          />
        ) : kept ? (
          hasSkillUpdate && keptRecord ? (
            <GetPill
              state={busy ? 'busy' : 'update'}
              label={busy ? t('row.updating') : t('workflow.update.button')}
              ariaLabel={t('row.action', { action: t('workflow.update.button'), name: title })}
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
  query,
  first,
  whyText,
}: {
  entry: WireWorkflowEntry
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t, i18n } = useTranslation('marketplace')
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const name = workflowName(entry, i18n.language)
  const kettu = kettuPublisher(entry)
  const communityListingId = entry.origin?.kind === 'community' ? entry.origin.listingId : null
  const multi = useMultiHostWorkflowStatus(
    communityListingId,
    isMultiHost && Boolean(communityListingId),
  )
  const publisher = kettu
    ? 'Kettu'
    : entry.origin?.kind === 'community'
      ? formatPublisherLabel(entry.origin.handle, false)
      : t('workflow.by.you')
  const open = () =>
    isMultiHost && communityListingId
      ? openMarketplace({ item: itemKey({ kind: 'community', id: communityListingId }), tab })
      : openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab })
  const { update } = useWorkflowStanding(entry)

  const subject = workflowSubject(entry)

  return (
    <EntryPresentationFrame
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={kettu !== null}
      publisher={publisher}
      kindLabel={hideKind ? null : t('kind.workflow')}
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
        isMultiHost && communityListingId ? (
          <MultiHostInstallAction
            itemName={name}
            summary={multi.summary}
            busy={multi.busy}
            onInstallHost={(targetHostId) =>
              void addCommunityWorkflow(
                scopeOfHost(targetHostId),
                { id: communityListingId, name },
                { tab, stay: true, approve: true },
              )
            }
            onInstallAllOnline={(hostIds) =>
              void runBatchHostInstall(
                name,
                targetHosts,
                hostIds,
                async (targetScope, _host, fail) => {
                  const outcome = await addCommunityWorkflow(
                    targetScope,
                    { id: communityListingId, name },
                    {
                      tab,
                      stay: true,
                      approve: true,
                      silentSuccess: true,
                      silentError: true,
                      onError: fail,
                    },
                  )
                  return outcome === 'updated'
                },
                { key: thingKey('workflows', communityListingId), kind: 'workflows' },
              )
            }
            onOpen={open}
          />
        ) : update ? (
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
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const scope = useHostScope()
  const name = communityName(item, locale)
  const description = communityDescription(item, locale)
  const publisher = formatPublisherLabel(item.handle, item.official)
  // A theme follows the account to every computer, so it has no picker of computers.
  const action = useMarketplaceThemeAction(item.id, name)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const subject = communitySubject(item)

  return (
    <EntryPresentationFrame
      variant={variant}
      tile={<CommunityThemeCompactTile item={item} installedTheme={action.installed?.theme} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t('kind.theme')}
      description={description}
      whyText={whyText}
      query={query}
      first={first}
      onOpen={open}
      action={
        action.inUse ? (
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
          scope.hostId === null ? (
            <GetPill
              state={action.busy === 'use' ? 'busy' : 'use'}
              label={t('themes.home.useTheme')}
              ariaLabel={t('row.action', { action: t('themes.home.useTheme'), name })}
              onClick={() => void action.useTheme()}
            />
          ) : (
            <GetPill
              state="done"
              label={t('listing.installed')}
              ariaLabel={t('mcp.openNamed', { name })}
              onClick={open}
            />
          )
        ) : (
          <GetPill
            state={action.busy === 'install' ? 'busy' : 'install'}
            label={action.busy === 'install' ? t('row.installing') : t('row.install')}
            ariaLabel={t('row.action', { action: t('row.install'), name })}
            onClick={() => void action.install({ use: false })}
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
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const addedWorkflow = useListingWorkflow(item.kind === 'workflow' ? item.id : null)
  const installedPlugin = usePluginOfListing(item.kind === 'agent-plugin' ? item.id : null)
  const localizedItem =
    item.kind === 'agent-plugin'
      ? mergeCommunityLocales(item, pluginContentsLocales(installedPlugin?.contents))
      : item
  const name =
    item.kind === 'workflow'
      ? communityWorkflowName(item, addedWorkflow?.workflow, locale)
      : communityName(localizedItem, locale)
  const description =
    item.kind === 'workflow'
      ? communityWorkflowDescription(item, addedWorkflow?.workflow, locale)
      : communityDescription(localizedItem, locale)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const publisher = formatPublisherLabel(item.handle, item.official)
  const kindKey = COMMUNITY_KIND_KEY[item.kind]
  const subject = communitySubject(item)

  return (
    <EntryPresentationFrame
      variant={variant}
      tile={<ItemTile subject={subject} />}
      cover={variant === 'featured' ? featuredCoverArt(subject) : undefined}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t(`kind.${kindKey}`)}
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
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const keptRecord = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptRecord ? updateFor(standing, keptRecord.version) : null
  const busy = useBusy(busyKey('skill', id))
  const multi = useMultiHostSkillStatus(id, undefined, isMultiHost)

  if (isMultiHost) {
    return (
      <MultiHostInstallAction
        itemName={name}
        summary={multi.summary}
        busy={multi.busy}
        onInstallHost={(targetHostId) =>
          void installSkill(scopeOfHost(targetHostId), { kind: 'kettu', id: item.id }, 'all', id, {
            changeAgents: (installedId) =>
              requestQuickAgents({ kind: 'skill', id: installedId, hostId: targetHostId }),
          })
        }
        onInstallAllOnline={(hostIds) =>
          void runBatchHostInstall(
            name,
            targetHosts,
            hostIds,
            (targetScope, _host, fail) =>
              installSkill(targetScope, { kind: 'kettu', id: item.id }, 'all', id, {
                silentToast: true,
                silentError: true,
                onError: fail,
              }),
            { key: thingKey('skills', id), kind: 'skills' },
          )
        }
        onOpen={onOpen}
      />
    )
  }

  if (kept) {
    if (nextVer && keptRecord) {
      return (
        <GetPill
          state={busy ? 'busy' : 'update'}
          label={busy ? t('row.updating') : t('workflow.update.button')}
          ariaLabel={t('row.action', { action: t('workflow.update.button'), name })}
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
      onClick={() =>
        void installSkill(scope, { kind: 'kettu', id: item.id }, 'all', id, {
          changeAgents: (installedId) =>
            requestQuickAgents({ kind: 'skill', id: installedId, hostId: scope.hostId }),
        })
      }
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
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const added = useListingWorkflow(item.id)
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const busy = useBusy(busyKey('community', item.id))
  const multi = useMultiHostWorkflowStatus(item.id, isMultiHost)

  if (isMultiHost) {
    return (
      <MultiHostInstallAction
        itemName={name}
        summary={multi.summary}
        busy={multi.busy}
        onInstallHost={(targetHostId) =>
          void addCommunityWorkflow(scopeOfHost(targetHostId), item, {
            tab,
            stay: true,
            approve: true,
          })
        }
        onInstallAllOnline={(hostIds) =>
          void runBatchHostInstall(
            name,
            targetHosts,
            hostIds,
            async (targetScope, _host, fail) => {
              const outcome = await addCommunityWorkflow(targetScope, item, {
                tab,
                stay: true,
                approve: true,
                silentSuccess: true,
                silentError: true,
                onError: fail,
              })
              return outcome === 'updated'
            },
            { key: thingKey('workflows', item.id), kind: 'workflows' },
          )
        }
        onOpen={onOpen}
      />
    )
  }

  if (added) {
    const installedVer = added.origin?.kind === 'community' ? added.origin.version : null
    const nextVer = updateFor(standing, installedVer)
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
      label={busy ? t('row.installing') : t('row.install')}
      ariaLabel={t('row.action', { action: t('row.install'), name })}
      onClick={() => void addCommunityWorkflow(scope, item, { tab, stay: true, approve: true })}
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
  const { isMultiHost } = useMarketplaceScopeInfo()
  const install = usePluginInstall()
  const plugin = usePluginOfListing(item.id)
  const [reviewOpen, setReviewOpen] = useState(false)
  const source = { kind: 'kettu', id: item.id } as const
  const reading = useSourceReading(source)
  const updating = useBusy(plugin ? pluginBusy(plugin.id) : '')
  const multi = useMultiHostPluginStatus(item.id, isMultiHost)

  if (isMultiHost) {
    return (
      <>
        <MultiHostInstallAction
          itemName={name}
          summary={multi.summary}
          busy={multi.busy}
          onInstallHost={(targetHostId) =>
            void install.start(source, {
              scope: scopeOfHost(targetHostId),
              meta: { publisher: item.handle, official: item.official },
            })
          }
          onInstallAllOnline={(hostIds) =>
            installOnComputers(install, source, hostIds, {
              publisher: item.handle,
              official: item.official,
            })
          }
          onOpen={onOpen}
        />
        {install.dialogs}
      </>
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
  const { isMultiHost } = useMarketplaceScopeInfo()
  const id = kettuId(item.id)
  const keptRecord = scope.useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptRecord ? updateFor(standing, keptRecord.version) : null
  const busy = useInstalling(id)
  const multi = useMultiHostMcpStatus(id, null, isMultiHost)

  if (isMultiHost) {
    return (
      <MultiHostInstallAction
        itemName={name}
        summary={multi.summary}
        busy={multi.busy}
        item={{ oneAtATime: true }}
        onInstallHost={() => onOpen()}
        onOpen={onOpen}
      />
    )
  }

  if (keptRecord) {
    if (nextVer) {
      return (
        <GetPill
          state={busy ? 'busy' : 'update'}
          label={busy ? t('row.updating') : t('workflow.update.button')}
          ariaLabel={t('row.action', { action: t('workflow.update.button'), name })}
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
      onClick={onOpen}
    />
  )
}

function NativePluginDiscoverItem({
  plugin,
  tab,
  variant,
  hideKind,
  query,
  first,
  whyText,
}: {
  plugin: NativePluginRecord
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind: boolean
  query?: string
  first?: boolean
  whyText?: string | null
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const [busy, setBusy] = useState(false)
  const [guardOpen, setGuardOpen] = useState(false)
  const text = nativePluginLocaleText(plugin.manifest, locale)
  const open = () => openMarketplace({ item: nativePluginItemKey(plugin.id), tab, hostId: null })
  const installed = plugin.installState === 'installed'
  const installing =
    busy || plugin.installState === 'downloading' || plugin.installState === 'verifying'
  const hasUpdate = installed && Boolean(plugin.updateAvailable)

  const install = async () => {
    setBusy(true)
    try {
      await window.kettu.nativePlugins.install(plugin.id)
      toast(t('nativePlugins.toast.installed', { name: text.title }), undefined, {
        tone: 'success',
      })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(false)
    }
  }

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
        description={text.summary ?? text.description ?? null}
        whyText={whyText}
        query={query}
        first={first}
        onOpen={open}
        action={
          installed ? (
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
    </>
  )
}

export function DiscoverEntryItem({
  entry,
  tab,
  variant,
  hideKind = false,
  query,
  first,
}: {
  entry: DiscoverEntry
  tab: MarketplaceTab
  variant: PresentationVariant
  hideKind?: boolean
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
          <div key={idx} className="mk4-fc mk4-fc--skeleton" aria-hidden="true">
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
  query,
}: {
  entries: readonly DiscoverEntry[]
  pending?: number
  tab: MarketplaceTab
  hideKind?: boolean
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
    <div className="mx-rows">
      {entries.map((entry) => (
        <DiscoverEntryItem
          key={entry.key}
          entry={entry}
          tab={tab}
          variant="row"
          hideKind={hideKind}
          query={query}
        />
      ))}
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
        <div role="menu" aria-label={t('skillsPage.sortLabel')}>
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

/** MCP servers kind page: Sort menu, use filter chips with counts, one 2-col list, pagination. */
export function McpKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const [category, setCategory] = useState<McpCategory | 'all'>('all')
  const [sort, setSort] = useState<CatalogSort>('popular')

  const model = buildMcpPageModel(src, { category, sort }, i18n.language)
  const pager = useMarketPagination({
    scopeKey: `${category}|${sort}`,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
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
        showScope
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

      {!model.pending && model.entries.length === 0 ? (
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
    </>
  )
}

/** Plugins kind page: one unified 2-column list with Sort and numbered pagination. */
export function PluginsKindPage({ src }: { src: DiscoverSources }) {
  const { t, i18n } = useTranslation('marketplace')
  const sectionRef = useRef<HTMLElement | null>(null)
  const catalogOff = useMarketplaceCatalogOffHere()
  const [sort, setSort] = useState<CatalogSort>('popular')

  const model = buildPluginsPageModel(src, { sort }, i18n.language)
  const pager = useMarketPagination({
    scopeKey: sort,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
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
        showScope
        end={
          catalogOff && !model.pending && model.entries.length === 0 ? undefined : (
            <SortDropdown sort={sort} onChange={setSort} />
          )
        }
      />

      {!model.pending && model.entries.length === 0 ? (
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
  const [sort, setSort] = useState<CatalogSort>('popular')

  const model = buildWorkflowsPageModel(src, { sort }, i18n.language)
  const pager = useMarketPagination({
    scopeKey: sort,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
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
        showScope
        end={
          catalogOff && !model.pending && model.entries.length === 0 ? undefined : (
            <SortDropdown sort={sort} onChange={setSort} />
          )
        }
      />

      {!model.pending && model.entries.length === 0 ? (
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
  const [scenario, setScenario] = useState<SkillScenario | 'all'>('all')
  const [publisher, setPublisher] = useState<string>('all')
  const [sort, setSort] = useState<CatalogSort>('popular')
  const [pubOpen, setPubOpen] = useState(false)

  const model = buildSkillsPageModel(src, { scenario, publisher, sort }, i18n.language)
  const pager = useMarketPagination({
    scopeKey: `${scenario}|${publisher}|${sort}`,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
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
        showScope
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
                <div role="menu" aria-label={t('skillsPage.publisherLabel')}>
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

      {!model.pending && model.entries.length === 0 ? (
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
  const [selected, setSelected] = useState<{ q: string; kind: DiscoverKind }>({
    q: query,
    kind: 'all',
  })
  const kind: DiscoverKind = selected.q === query ? selected.kind : 'all'
  const setKind = (next: DiscoverKind) => setSelected({ q: query, kind: next })

  const countForKind = (id: DiscoverKind): number =>
    buckets.counts[id] > 0 ? buckets.counts[id] : installedMatches.counts[id]

  const effectiveKind: DiscoverKind = kind !== 'all' && countForKind(kind) === 0 ? 'all' : kind
  const kindTitle = (id: Exclude<DiscoverKind, 'all'>): string =>
    id === 'mcp' ? t('sections.mcp') : t(`page.tabs.${id}`)

  const activeEntries = effectiveKind === 'all' ? buckets.all : buckets.byKind[effectiveKind]
  const visibleInstalledCount =
    effectiveKind === 'all' ? installedMatches.total : installedMatches.counts[effectiveKind]

  const subtitle = (() => {
    const total = buckets.counts.all
    const installed = installedMatches.total
    if (total > 0 && installed > 0) {
      return t('search.resultsSubtitleWithInstalled', { total, installed })
    }
    if (total > 0) return t('search.resultsSubtitle', { total })
    if (installed > 0) return t('search.installedOnlySubtitle', { installed })
    return buckets.pending ? undefined : t('search.noneTitle')
  })()

  const hasAnyMatches = buckets.counts.all > 0 || installedMatches.total > 0

  return (
    <>
      <MarketPageHead title={t('search.resultsTitle', { query })} subtitle={subtitle} showScope />

      {hasAnyMatches && (
        <div
          className="mk4-filters"
          style={{ marginTop: 18 }}
          role="group"
          aria-label={t('page.search')}
        >
          <button
            type="button"
            className="mx-fchip"
            aria-pressed={effectiveKind === 'all'}
            onClick={() => setKind('all')}
          >
            <span>{t('page.tabs.all')}</span>
            <small>{countForKind('all')}</small>
          </button>
          {SEARCH_GROUP_ORDER.map((id) => {
            const count = countForKind(id)
            if (count === 0 && effectiveKind !== id) return null
            return (
              <button
                key={id}
                type="button"
                className="mx-fchip"
                aria-pressed={effectiveKind === id}
                onClick={() => setKind(id)}
              >
                <span>{kindTitle(id)}</span>
                <small>{count}</small>
              </button>
            )
          })}
        </div>
      )}

      <SearchInstalledSection query={query} kind={effectiveKind} matches={installedMatches} />

      {activeEntries.length === 0 && buckets.pending ? (
        <section className="mx-dsec">
          <FeaturedRow entries={[]} pending={3} tab={effectiveKind} />
        </section>
      ) : activeEntries.length === 0 && visibleInstalledCount === 0 ? (
        <div className="ui-as-rise ui-as-int-empty">
          <EmptyState title={t('search.noneTitle')} text={t('search.none', { query })} />
        </div>
      ) : activeEntries.length === 0 ? null : effectiveKind === 'all' ? (
        <>
          {buckets.bestMatches.length > 0 && (
            <section className="mx-dsec" style={{ marginTop: 26 }}>
              <div className="mx-sechead">
                <h2>{t('search.bestMatches')}</h2>
              </div>
              <div className="mx-best">
                {buckets.bestMatches.map((entry) => (
                  <DiscoverEntryItem
                    key={entry.key}
                    entry={entry}
                    tab="all"
                    variant="hit"
                    query={query}
                  />
                ))}
              </div>
            </section>
          )}

          {SEARCH_GROUP_ORDER.map((groupKind) => {
            const entries = buckets.remainingByKind[groupKind]
            if (entries.length === 0) return null
            const totalForKind = buckets.counts[groupKind]
            const showAllBtn =
              entries.length > SEARCH_GROUP_PREVIEW || entries.length < totalForKind
            const preview = entries.slice(0, SEARCH_GROUP_PREVIEW)
            return (
              <section key={groupKind} className="mx-dsec">
                <div className="mx-sechead">
                  <h2>{kindTitle(groupKind)}</h2>
                  <span className="mx-sechead__n">{totalForKind}</span>
                  {showAllBtn && (
                    <div className="mx-sechead__end">
                      <button type="button" className="mx-more" onClick={() => setKind(groupKind)}>
                        <span>{t('search.showAllCount', { count: totalForKind })}</span>
                        <Icon icon={ArrowRight01Icon} size={14} />
                      </button>
                    </div>
                  )}
                </div>
                <DiscoverRowColumns entries={preview} tab={groupKind} query={query} />
              </section>
            )
          })}
        </>
      ) : (
        <section className="mx-dsec">
          <div className="mx-sechead">
            <h2>{kindTitle(effectiveKind)}</h2>
            <span className="mx-sechead__n">{activeEntries.length}</span>
          </div>
          <DiscoverRowColumns entries={activeEntries} tab={effectiveKind} query={query} />
        </section>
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

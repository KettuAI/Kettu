// The single Marketplace card (D2): tile, name with one trust signal (verified badge OR community
// installs, never both), publisher · kind, description, and one action (Install or ✓ Installed).

import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { CheckmarkBadge01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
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
import { aggregateMarketplaceHostStatus } from '@shared/marketplace-multi-host'
import type { WireWorkflowEntry } from '@shared/workflow'
import { thingKey } from '@shared/marketplace-computers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { installServer, installSkill } from './actions'
import { entryDescription, formatPublisherLabel, type DiscoverEntry } from './discover-model'
import {
  useBusy,
  useConnectFlow,
  useInstalling,
  useInstallsLabel,
  useKept,
  useKeptSkill,
  useMatchedServer,
} from './hooks'
import { McpInstallDialog } from './install-dialogs'
import {
  runBatchHostInstall,
  useMarketplaceScopeInfo,
  useMultiHostMcpStatus,
  useMultiHostPluginStatus,
  useMultiHostSkillStatus,
  useMultiHostWorkflowStatus,
} from './multi-host'
import { MultiHostInstallAction } from './multi-host-ui'
import { requestQuickAgents } from './quick-agents'
import { asksFirst, itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import { NativePluginIcon } from './native-plugin-icon'
import { nativePluginItemKey } from './native-plugin-hooks'
import { applyAvailablePluginUpdate, pluginBusy } from './plugin-actions'
import {
  installOnComputers,
  usePluginInstall,
  usePluginOfListing,
  useSourceReading,
} from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { communitySubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ThemeDiscoverCard, type ThemeCardVariant } from './theme-cards'
import { ItemTile } from './tiles'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { updateCommunitySkill, updateManagedSkill } from './actions'
import { addCommunityWorkflow, useListingWorkflow, useWorkflowStanding } from './workflow-actions'
import { WorkflowUpdateButton } from './workflows'
import {
  communityWorkflowDescription,
  communityWorkflowName,
  kettuPublisher,
  workflowName,
} from './workflow-model'

/** Blue verified badge shown beside a verified publisher's item name. */
export function VerifiedBadge() {
  const { t } = useTranslation('marketplace')
  const label = t('listing.verified')
  return (
    <span className="mx-ok" title={label} aria-label={label}>
      <Icon icon={CheckmarkBadge01Icon} size={14} />
    </span>
  )
}

/** Muted installed indicator rendered in place of Install once an item is installed. */
export function CardInstalled() {
  const { t } = useTranslation('marketplace')
  return (
    <span className="mx-done">
      <Icon icon={Tick02Icon} size={14} />
      {t('listing.installed')}
    </span>
  )
}

/** Shared 3-column card shell. */
export function MarketCardFrame({
  tile,
  name,
  verified,
  publisher,
  kindLabel,
  communityInstalls,
  description,
  action,
  onOpen,
}: {
  tile: ReactNode
  name: string
  verified: boolean
  publisher: string | null
  /** Omitted inside a kind-filtered list per design. */
  kindLabel: string | null
  /** Only passed for unverified community items (D2: never alongside verified badge). */
  communityInstalls?: string | null
  description: string | null
  action: ReactNode
  onOpen: () => void
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }

  return (
    <article className="mx-card" tabIndex={0} role="link" onClick={onOpen} onKeyDown={onKeyDown}>
      <div className="mx-card__top">
        {tile}
        <div className="mx-id">
          <span className="mx-id__name">
            <span title={name}>{name}</span>
            {verified && <VerifiedBadge />}
          </span>
          <span className="mx-id__by">
            {publisher && <span title={publisher}>{publisher}</span>}
            {kindLabel && <span>{kindLabel}</span>}
            {!verified && communityInstalls && <span>{communityInstalls}</span>}
          </span>
        </div>
        <div
          className="mx-card__act"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {action}
        </div>
      </div>
      {description && <p className="mx-card__desc">{description}</p>}
    </article>
  )
}

export function MarketCardSkeleton({ variant = 'compact' }: { variant?: ThemeCardVariant }) {
  if (variant === 'rich') {
    return (
      <div className="mx-card mx-theme-card mx-card--skeleton" aria-hidden="true">
        <Skeleton className="mx-theme-card__stage" />
        <div className="mx-card__top">
          <div className="mx-id mx-card--skeleton__lines">
            <Skeleton className="k-mkt-skeleton__name" />
            <Skeleton className="k-mkt-skeleton__line" />
          </div>
        </div>
        <div className="mx-card--skeleton__lines">
          <Skeleton className="k-mkt-skeleton__line" />
        </div>
        <div className="mx-theme-parts-row">
          <Skeleton className="mx-theme-card--skeleton__pill" />
          <Skeleton className="mx-theme-card--skeleton__pill" />
        </div>
      </div>
    )
  }
  return (
    <div className="mx-card mx-card--skeleton" aria-hidden="true">
      <div className="mx-card__top">
        <Skeleton className="k-mkt-skeleton__tile" />
        <div className="mx-id mx-card--skeleton__lines">
          <Skeleton className="k-mkt-skeleton__name" />
          <Skeleton className="k-mkt-skeleton__line" />
        </div>
      </div>
      <div className="mx-card--skeleton__lines">
        <Skeleton className="k-mkt-skeleton__line" />
      </div>
    </div>
  )
}

/** Renders the unified card for any DiscoverEntry. */
export function DiscoverCard({
  entry,
  tab,
  hideKind = false,
  themeCard = 'compact',
}: {
  entry: DiscoverEntry
  tab: MarketplaceTab
  hideKind?: boolean
  themeCard?: ThemeCardVariant
}) {
  switch (entry.kind) {
    case 'mcp':
      return <McpDiscoverCard server={entry.server} tab={tab} hideKind={hideKind} />
    case 'skill':
      return <SkillDiscoverCard skill={entry.skill} tab={tab} hideKind={hideKind} />
    case 'workflow':
      return <WorkflowDiscoverCard entry={entry.workflow} tab={tab} hideKind={hideKind} />
    case 'community':
      return (
        <CommunityDiscoverCard
          item={entry.item}
          tab={tab}
          hideKind={hideKind}
          themeCard={themeCard}
        />
      )
    case 'native':
      return <NativePluginDiscoverCard plugin={entry.plugin} tab={tab} hideKind={hideKind} />
  }
}

export function McpDiscoverCard({
  server,
  tab,
  hideKind = false,
}: {
  server: CatalogServer
  tab: MarketplaceTab
  hideKind?: boolean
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

  return (
    <>
      <MarketCardFrame
        tile={<ItemTile subject={serverSubject(server)} />}
        name={server.title}
        verified={server.official}
        publisher={server.publisher || null}
        kindLabel={hideKind ? null : t('kind.mcp')}
        description={server.description || null}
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
            <CardInstalled />
          ) : (
            <Button
              size="sm"
              variant="secondary"
              loading={busy || Boolean(flow && flow.phase !== 'failed')}
              aria-label={t('row.action', { action: t('row.install'), name: server.title })}
              onClick={() => installOn(scope.hostId)}
            >
              {t('row.install')}
            </Button>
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

export function SkillDiscoverCard({
  skill,
  tab,
  hideKind = false,
}: {
  skill: CatalogSkill
  tab: MarketplaceTab
  hideKind?: boolean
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

  return (
    <MarketCardFrame
      tile={<ItemTile subject={skillSubject(skill.name)} />}
      name={title}
      verified={verified}
      publisher={skill.publisher}
      kindLabel={hideKind ? null : t('kind.skill')}
      description={skill.description || null}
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
            <Button
              size="sm"
              variant="secondary"
              loading={busy}
              aria-label={t('row.action', { action: t('workflow.update.button'), name: title })}
              onClick={() => void updateManagedSkill(scope, keptRecord)}
            >
              {t('workflow.update.button')}
            </Button>
          ) : (
            <CardInstalled />
          )
        ) : (
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            aria-label={t('row.action', { action: t('row.install'), name: title })}
            onClick={handleInstall}
          >
            {t('row.install')}
          </Button>
        )
      }
    />
  )
}

function WorkflowDiscoverCard({
  entry,
  tab,
  hideKind = false,
}: {
  entry: WireWorkflowEntry
  tab: MarketplaceTab
  hideKind?: boolean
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

  return (
    <MarketCardFrame
      tile={<ItemTile subject={workflowSubject(entry)} />}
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
          <CardInstalled />
        )
      }
    />
  )
}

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

export function CommunityDiscoverCard({
  item,
  tab,
  hideKind = false,
  themeCard = 'compact',
}: {
  item: CommunityItem
  tab: MarketplaceTab
  hideKind?: boolean
  themeCard?: ThemeCardVariant
}) {
  if (item.kind === 'theme') {
    return <ThemeDiscoverCard item={item} tab={tab} hideKind={hideKind} variant={themeCard} />
  }
  return <CommunityItemCard item={item} tab={tab} hideKind={hideKind} />
}

function CommunityItemCard({
  item,
  tab,
  hideKind = false,
}: {
  item: CommunityItem
  tab: MarketplaceTab
  hideKind?: boolean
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
  const installsLabel = useInstallsLabel()
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const publisher = formatPublisherLabel(item.handle, item.official)
  const kindKey = COMMUNITY_KIND_KEY[item.kind]
  // D2: install count is shown only for unverified community items.
  const installsText =
    !item.official && item.installs !== null && item.installs > 0
      ? installsLabel(item.installs)
      : null

  return (
    <MarketCardFrame
      tile={<ItemTile subject={communitySubject(item)} />}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t(`kind.${kindKey}`)}
      communityInstalls={installsText}
      description={description}
      onOpen={open}
      action={<CommunityCardAction item={item} name={name} tab={tab} onOpen={open} />}
    />
  )
}

function CommunityCardAction({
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
  if (item.kind === 'skill') return <CommunitySkillAction item={item} name={name} />
  if (item.kind === 'workflow') return <CommunityWorkflowAction item={item} name={name} tab={tab} />
  if (item.kind === 'agent-plugin') return <CommunityPluginAction item={item} name={name} />
  if (item.kind === 'mcp-server') {
    return <CommunityServerAction item={item} name={name} tab={tab} onOpen={onOpen} />
  }
  return null
}

function CommunitySkillAction({ item, name }: { item: CommunityItem; name: string }) {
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
      />
    )
  }

  if (kept) {
    if (nextVer && keptRecord) {
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          aria-label={t('row.action', { action: t('workflow.update.button'), name })}
          onClick={() => void updateCommunitySkill(scope, keptRecord)}
        >
          {t('workflow.update.button')}
        </Button>
      )
    }
    return <CardInstalled />
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      loading={busy}
      aria-label={t('row.action', { action: t('row.install'), name })}
      onClick={() =>
        void installSkill(scope, { kind: 'kettu', id: item.id }, 'all', id, {
          changeAgents: (installedId) =>
            requestQuickAgents({ kind: 'skill', id: installedId, hostId: scope.hostId }),
        })
      }
    >
      {t('row.install')}
    </Button>
  )
}

function CommunityWorkflowAction({
  item,
  name,
  tab,
}: {
  item: CommunityItem
  name: string
  tab: MarketplaceTab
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
      />
    )
  }

  if (added) {
    const installedVer = added.origin?.kind === 'community' ? added.origin.version : null
    const nextVer = updateFor(standing, installedVer)
    if (nextVer) {
      return <WorkflowUpdateButton entry={added} name={name} tab={tab} size="sm" />
    }
    return <CardInstalled />
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      loading={busy}
      aria-label={t('row.action', { action: t('row.install'), name })}
      onClick={() => void addCommunityWorkflow(scope, item, { tab, stay: true, approve: true })}
    >
      {t('row.install')}
    </Button>
  )
}

function CommunityPluginAction({ item, name }: { item: CommunityItem; name: string }) {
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
        />
        {install.dialogs}
      </>
    )
  }

  if (plugin) {
    if (plugin.held) {
      return (
        <>
          <Button
            size="sm"
            variant="secondary"
            aria-label={t('row.action', { action: t('mcp.review'), name })}
            onClick={() => setReviewOpen(true)}
          >
            {t('mcp.review')}
          </Button>
          {reviewOpen && (
            <PluginUpdateDialog plugin={plugin} open={reviewOpen} onOpenChange={setReviewOpen} />
          )}
        </>
      )
    }
    if (plugin.availableUpdate) {
      return (
        <>
          <Button
            size="sm"
            variant="secondary"
            loading={updating}
            aria-label={t('row.action', { action: t('workflow.update.button'), name })}
            onClick={() =>
              void applyAvailablePluginUpdate(scope, plugin, () => setReviewOpen(true))
            }
          >
            {t('workflow.update.button')}
          </Button>
          {reviewOpen && (
            <PluginUpdateDialog plugin={plugin} open={reviewOpen} onOpenChange={setReviewOpen} />
          )}
        </>
      )
    }
    return <CardInstalled />
  }
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        loading={reading}
        aria-label={t('row.action', { action: t('row.install'), name })}
        onClick={() =>
          void install.start(source, { meta: { publisher: item.handle, official: item.official } })
        }
      >
        {t('row.install')}
      </Button>
      {install.dialogs}
    </>
  )
}

function CommunityServerAction({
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
  const { isMultiHost } = useMarketplaceScopeInfo()
  const id = kettuId(item.id)
  const kept = useKept(id)
  const keptServer = scope.useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptServer ? updateFor(standing, keptServer.version) : null
  const busy = useBusy(busyKey('mcp', id))
  const multi = useMultiHostMcpStatus(id, null, isMultiHost)

  if (isMultiHost) {
    return (
      <MultiHostInstallAction
        itemName={name}
        summary={multi.summary}
        busy={multi.busy}
        item={{ oneAtATime: true }}
        onInstallHost={(targetHostId) =>
          openMarketplace({
            item: itemKey({ kind: 'community', id: item.id }),
            tab,
            hostId: targetHostId,
          })
        }
        onOpen={onOpen}
      />
    )
  }

  if (kept) {
    if (nextVer) {
      return (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          aria-label={t('row.action', { action: t('workflow.update.button'), name })}
          onClick={onOpen}
        >
          {t('workflow.update.button')}
        </Button>
      )
    }
    return <CardInstalled />
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      loading={busy}
      aria-label={t('row.action', { action: t('row.install'), name })}
      onClick={onOpen}
    >
      {t('row.install')}
    </Button>
  )
}

function NativePluginDiscoverCard({
  plugin,
  tab,
  hideKind = false,
}: {
  plugin: NativePluginRecord
  tab: MarketplaceTab
  hideKind?: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const [busy, setBusy] = useState(false)
  const [guardOpen, setGuardOpen] = useState(false)
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const text = nativePluginLocaleText(plugin.manifest, locale)
  const open = () => openMarketplace({ item: nativePluginItemKey(plugin.id), tab, hostId: null })
  const installed = plugin.installState === 'installed'
  const installing =
    busy || plugin.installState === 'downloading' || plugin.installState === 'verifying'
  const hasUpdate = installed && Boolean(plugin.updateAvailable)
  // A native plugin can only be put on the computer in front of you, so the picker of every
  // computer has this one to choose and says why the others cannot be.
  const hostSummary = aggregateMarketplaceHostStatus(
    targetHosts,
    (hostId) => hostId === null && installed,
    (hostId) => hostId === null,
  )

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
      <MarketCardFrame
        tile={<NativePluginIcon id={plugin.id} size="row" />}
        name={text.title}
        verified={plugin.manifest.official}
        publisher={plugin.manifest.official ? 'Kettu' : plugin.manifest.publisher}
        kindLabel={hideKind ? null : t('kind.plugin')}
        description={text.summary ?? text.description ?? null}
        onOpen={open}
        action={
          installed && hasUpdate ? (
            plugin.updateDeferred ? (
              <span className="mx-deferred-pill">{t('updates.afterDisconnectShort')}</span>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                loading={installing}
                title={
                  plugin.installedVersion && plugin.latestVersion
                    ? `v${plugin.installedVersion} → v${plugin.latestVersion}`
                    : undefined
                }
                aria-label={t('row.action', {
                  action: t('workflow.update.button'),
                  name: text.title,
                })}
                onClick={() => void update()}
              >
                {(plugin.activeSessionCount ?? 0) > 0
                  ? t('updates.updateEllipsis')
                  : t('workflow.update.button')}
              </Button>
            )
          ) : isMultiHost ? (
            <MultiHostInstallAction
              itemName={text.title}
              summary={hostSummary}
              busy={installing}
              item={{
                desktopOnly: true,
                platforms: plugin.manifest.platforms,
                remoteInstallable: false,
              }}
              onInstallHost={() => void install()}
              onOpen={open}
            />
          ) : installed ? (
            <CardInstalled />
          ) : (
            <Button
              size="sm"
              variant="secondary"
              loading={installing}
              aria-label={t('row.action', { action: t('row.install'), name: text.title })}
              onClick={() => void install()}
            >
              {t('row.install')}
            </Button>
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

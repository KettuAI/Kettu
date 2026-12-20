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
import type { WireWorkflowEntry } from '@shared/workflow'
import { canRunOn } from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { installServer, installSkill, updateCommunitySkill, updateManagedSkill } from './actions'
import {
  entryDescription,
  formatCatalogPublisher,
  formatPublisherLabel,
  type DiscoverEntry,
} from './discover-model'
import {
  useBusy,
  useConnectFlow,
  useInstalling,
  useKept,
  useKeptSkill,
  useMatchedServer,
} from './hooks'
import { McpInstallDialog } from './install-dialogs'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { requestQuickAgents } from './quick-agents'
import { asksFirst, itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import { NativePluginIcon } from './native-plugin-icon'
import { nativePluginItemKey } from './native-plugin-hooks'
import { applyAvailablePluginUpdate, pluginBusy } from './plugin-actions'
import { usePluginInstall, usePluginOfListing, useSourceReading } from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { communitySubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ThemeDiscoverCard, type ThemeCardVariant } from './theme-cards'
import { ItemTile } from './tiles'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { addCommunityWorkflow, useListingWorkflow, useWorkflowStanding } from './workflow-actions'
import { WorkflowUpdateButton } from './workflows'
import {
  communityWorkflowDescription,
  communityWorkflowName,
  kettuPublisher,
  workflowName,
} from './workflow-model'

/** Blue verified check shown after a verified publisher's name. */
export function VerifiedBadge({ size = 14 }: { size?: number }) {
  const { t } = useTranslation('marketplace')
  const label = t('itemPage.verifiedPublisher')
  return (
    <span className="mx-ok" title={label} aria-label={label}>
      <Icon icon={CheckmarkBadge01Icon} size={size} />
    </span>
  )
}

/** Unified publisher field: publisher name followed by the blue verified check when verified. */
export function PublisherField({
  name,
  verified,
  size = 12,
}: {
  name: string
  verified: boolean
  size?: number
}) {
  return (
    <span className="mk4-pub">
      <span title={name}>{name}</span>
      {verified && <VerifiedBadge size={size} />}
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
  description,
  action,
  onOpen,
}: {
  tile: ReactNode
  name: string
  verified: boolean
  publisher: string | null
  kindLabel: string | null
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
          </span>
          <span className="mx-id__by">
            {publisher && <PublisherField name={publisher} verified={verified} size={12} />}
            {kindLabel && <span>{kindLabel}</span>}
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
  const offline = useHostAway(scope.hostId) !== null
  const matched = useMatchedServer(server.id, server.spec)
  const busy = useInstalling(server.id)
  const flow = useConnectFlow(server.id)
  const [dialogOpen, setDialogOpen] = useState(false)

  const installed = Boolean(matched && !flow?.fresh)
  const needsDialog = Boolean(oauthFlow(server.spec) || asksFirst(server.spec))

  const open = () => {
    scope.useMarketplaceStore.getState().rememberServer(server)
    if (matched && matched.id !== server.id) {
      openMarketplace({ item: keptItemKey('mcp', matched.id), tab })
    } else {
      openMarketplace({ item: itemKey({ kind: 'mcp', id: server.id }), tab })
    }
  }

  const installHere = () => {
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

  return (
    <>
      <MarketCardFrame
        tile={<ItemTile subject={serverSubject(server)} />}
        name={server.title}
        verified={server.official}
        publisher={formatCatalogPublisher(server.publisher, server.id) || null}
        kindLabel={hideKind ? null : t('kind.mcp')}
        description={server.description || null}
        onOpen={open}
        action={
          installed ? (
            <CardInstalled />
          ) : (
            <Button
              size="sm"
              variant="secondary"
              disabled={offline}
              loading={busy || Boolean(flow && flow.phase !== 'failed')}
              aria-label={t('row.action', { action: t('row.install'), name: server.title })}
              onClick={installHere}
            >
              {t('row.install')}
            </Button>
          )
        }
      />
      {needsDialog && (
        <McpInstallDialog server={server} open={dialogOpen} onOpenChange={setDialogOpen} />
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
    if (sameName) {
      open()
      return
    }
    void installSkill(scope, { kind: 'catalog', id: skill.id }, 'all', skill.id, {
      changeAgents: (installedId) =>
        requestQuickAgents({ kind: 'skill', id: installedId, hostId: scope.hostId }),
    })
  }

  return (
    <MarketCardFrame
      tile={<ItemTile subject={skillSubject(skill.name)} />}
      name={title}
      verified={verified}
      publisher={formatCatalogPublisher(skill.publisher) || null}
      kindLabel={hideKind ? null : t('kind.skill')}
      description={skill.description || null}
      onOpen={open}
      action={
        kept ? (
          hasSkillUpdate && keptRecord ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={offline}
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
            disabled={offline}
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
  const name = workflowName(entry, i18n.language)
  const kettu = kettuPublisher(entry)
  const publisher = kettu
    ? 'Kettu'
    : entry.origin?.kind === 'community'
      ? formatPublisherLabel(entry.origin.handle, false)
      : t('workflow.by.you')
  const open = () => openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab })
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
        update ? (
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
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })
  const publisher = formatPublisherLabel(item.handle, item.official)
  const kindKey = COMMUNITY_KIND_KEY[item.kind]

  return (
    <MarketCardFrame
      tile={<ItemTile subject={communitySubject(item)} />}
      name={name}
      verified={item.official}
      publisher={publisher}
      kindLabel={hideKind ? null : t(`kind.${kindKey}`)}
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
    return <CommunityServerAction item={item} name={name} onOpen={onOpen} />
  }
  return null
}

function CommunitySkillAction({ item, name }: { item: CommunityItem; name: string }) {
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
        <Button
          size="sm"
          variant="secondary"
          disabled={offline}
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
      disabled={offline}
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
  const offline = useHostAway(scope.hostId) !== null
  const added = useListingWorkflow(item.id)
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const busy = useBusy(busyKey('community', item.id))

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
      disabled={offline}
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
  const offline = useHostAway(scope.hostId) !== null
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const install = usePluginInstall()
  const plugin = usePluginOfListing(item.id)
  const [reviewOpen, setReviewOpen] = useState(false)
  const source = { kind: 'kettu', id: item.id } as const
  const reading = useSourceReading(source)
  const updating = useBusy(plugin ? pluginBusy(plugin.id) : '')

  if (hasMultipleComputers && item.runtimeTier === 3 && chosen.desktop === false) {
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
          <Button
            size="sm"
            variant="secondary"
            disabled={offline}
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
            disabled={offline}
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
        disabled={offline}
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
  const kept = useKept(id)
  const keptServer = scope.useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const nextVer = keptServer ? updateFor(standing, keptServer.version) : null
  const busy = useBusy(busyKey('mcp', id))

  if (kept) {
    if (nextVer) {
      return (
        <Button
          size="sm"
          variant="secondary"
          disabled={offline}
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
      disabled={offline}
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
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const [busy, setBusy] = useState(false)
  const [guardOpen, setGuardOpen] = useState(false)
  const text = nativePluginLocaleText(plugin.manifest, locale)
  const open = () => openMarketplace({ item: nativePluginItemKey(plugin.id), tab })
  const installed = chosen.thisComputer && plugin.installState === 'installed'
  const installing =
    chosen.thisComputer &&
    (busy || plugin.installState === 'downloading' || plugin.installState === 'verifying')
  const hasUpdate = installed && Boolean(plugin.updateAvailable)
  const runnableOnChosen = canRunOn(chosen, {
    desktopOnly: !plugin.manifest.headless,
    platforms: plugin.manifest.platforms,
    remoteInstallable: false,
  })

  const install = async () => {
    setBusy(true)
    try {
      await window.kettu.nativePlugins.install(plugin.id)
      const undoAction = {
        label: t('redesign.toast.undo'),
        onClick: () => void window.kettu.nativePlugins.uninstall(plugin.id).catch(() => {}),
      }
      toast(
        hasMultipleComputers
          ? t('multiHost.toast.pluginInstalledOn', { name: text.title, host: chosen.name })
          : t('nativePlugins.toast.installed', { name: text.title }),
        undoAction,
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
          !chosen.thisComputer ? (
            <span className="mk4-cant">
              {runnableOnChosen
                ? t('computers.otherNotHere.installItself', { name: chosen.name })
                : t('computers.notOnPlatform', { system: platformName(chosen.platform) })}
            </span>
          ) : installed && hasUpdate ? (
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

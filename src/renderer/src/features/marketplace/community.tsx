import { McpInstalledHeaderActions, McpInstalledPage } from './mcp-server-page'
// The Kettu Marketplace in the directory: what people published, at the Community trust level,
// and the account's own Only me items. Their rows, install forms and listing, which install and
// keep each item like the other sources' and offer the listing's newer version as an update; a
// workflow added from it has the library's page instead.

import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  File02Icon,
  Flag02Icon,
  InformationCircleIcon,
  LayoutLeftIcon,
  Message01Icon,
  MoreHorizontalIcon,
  Notification01Icon,
  PlugSocketIcon,
  RefreshIcon,
  Search01Icon,
  Settings01Icon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
  UserMultiple02Icon,
  ViewIcon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  communityDescription,
  communityName,
  kettuId,
  mergeCommunityLocales,
  pluginContentsLocales,
  resolveCommunityAbout,
  type BundleRef,
  type CommunityWorkflow,
} from '@shared/market-community'
import type { MarketListing, PublishKind } from '@shared/market-publish'
import { displayTitle, type CatalogServer } from '@shared/marketplace'
import { cleanItemCopy } from '@shared/marketplace-item'
import { stepName } from '@shared/workflow'
import { thingKey } from '@shared/marketplace-computers'
import { ComputerRail } from './computer-rail'
import { pluginListingKey, workflowListingKey } from './computer-things'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { backTo } from '@renderer/app/history'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { cancelSignIn, signIn, useAccountStore } from '@renderer/stores/account'
import { scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { busyKey, communityScopeKey } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import {
  openMarketplace,
  openSettings,
  openSettingsRow,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { RunSettings } from './run-settings'
import { installServer, installSkill, updateCommunityServer, updateCommunitySkill } from './actions'
import { ConnectionControls } from './connect'
import { DiscoverEntryItem } from './discover-views'
import { formatPublisherLabel } from './discover-model'
import { useBusy, useInstallsLabel } from './hooks'
import { BundleInstallButton, BundleNote, BundleUpdateButton } from './bundle-install'
import { CommunityRow } from './community-row'
import { McpInstallDialog } from './install-dialogs'
import {
  backLabelForTab,
  mcpExamplePrompts,
  mcpNeedsFromSpec,
  mcpRunsSummary,
  mcpSignInFactText,
  pluginSandboxNeeds,
  skillExamplePrompts,
  type NeedItem,
} from './item-page-model'
import {
  BeforeYouInstallBox,
  ItemCardList,
  ItemFactsStrip,
  ItemHero,
  PublisherBox,
  SingleColumnMoreSection,
  TryAskingSection,
  WorkflowStepsStrip,
  WorksWithValue,
  type CardListRow,
  type FactItem,
} from './item-page-parts'
import { KeptControls, Runs } from './listing'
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
import { asksFirst, fromKept, itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import { ListingFrame, ListingSkeleton } from './parts'
import { usePublishedStore } from './published-hooks'
import { publishedItem, publisherItem } from './published-keys'
import { ReportDialog } from './report-dialog'
import { QuietNote, type ItemKind } from './rows'
import { KeptSkillControls } from './skills'
import { PluginListingAction, PluginControls } from './plugin-ui'
import { installOnComputers, usePluginInstall, usePluginOfListing } from './plugin-hooks'
import { openPluginPage } from './plugin-landing'
import { addsTags, pluginTitle } from './plugin-model'
import { communitySubject } from './tile-art'
import { ThemeListingPage } from './theme-listing'
import { ItemTile } from './tiles'
import { addCommunityWorkflow } from './workflow-actions'
import { FlowSkeleton } from './workflow-flow'
import { communityWorkflowDescription, communityWorkflowName, waitsForYou } from './workflow-model'

// Bound to the namespace only: each call reads the language shown at the time.

export { CommunityRow }

const KIND = {
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  'mcp-server': 'mcp',
  'agent-plugin': 'plugin',
  theme: 'theme',
  'avatar-pack': 'avatarPack',
} as const satisfies Record<PublishKind, ItemKind>

/** A listing's page as the host gave it; `fresh` reads it again even when one was read before. */
function useCommunityListing(id: string, fresh = false) {
  const { useMarketplaceStore } = useHostScope()
  const state = useMarketplaceStore((s) => s.communityListings[id] ?? null)
  useEffect(() => {
    void useMarketplaceStore.getState().loadCommunityListing(id, fresh)
  }, [id, fresh, useMarketplaceStore])
  return state ?? { listing: null, error: null }
}

/**
 * The Community section's line while Kettu's services are off, the host is signed out, or a
 * browser sign-in is waiting, with what gets it there on this computer.
 */
export function CommunitySignedOut() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const status = useAccountStore((s) => s.status)
  const here = hostId === null && !isWeb
  if (cloudOff) {
    return (
      <QuietNote
        action={
          here ? (
            <Button
              size="md"
              variant="ghost"
              onClick={() => openSettingsRow('general', null, 'cloud')}
            >
              {t('community.openSettings')}
            </Button>
          ) : undefined
        }
      >
        {t('community.servicesOff')}
      </QuietNote>
    )
  }
  if (here && status?.state === 'signing-in') {
    return (
      <QuietNote
        action={
          <span className="k-mkt-stale__actions">
            <Button size="md" variant="ghost" onClick={() => void signIn()}>
              {t('community.openAgain')}
            </Button>
            <Button size="md" variant="ghost" onClick={() => void cancelSignIn()}>
              {t('settings:account.cancel')}
            </Button>
          </span>
        }
      >
        {t('settings:account.waitingHint')}
      </QuietNote>
    )
  }
  const signedIn = status?.state === 'signed-in'
  const failure = status?.state === 'signed-out' ? status.failure : null
  return (
    <QuietNote
      action={
        here ? (
          signedIn ? (
            <Button size="md" variant="ghost" onClick={() => openSettings('account')}>
              {t('community.openAccount')}
            </Button>
          ) : (
            <Button size="md" variant="ghost" onClick={() => void signIn()}>
              {t('community.signIn')}
            </Button>
          )
        ) : undefined
      }
    >
      {t('community.signedOut')}
      {here && failure && (
        <span role="alert" className="k-mkt-stale__failure">
          {t(`settings:account.failures.${failure}`)}
        </span>
      )}
    </QuietNote>
  )
}

/** A listing of the Kettu Marketplace: what it is, who published it, and Install or its controls. */
export function CommunityListingPage({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const page = useCommunityListing(id, true)
  const backLabel = backLabelForTab(tab, t)
  if (!page.listing) {
    return (
      <ListingFrame back={back} label={backLabel}>
        {page.error ? (
          <ListingProblem
            title={t('community.readFailed')}
            text={page.error}
            retry={() => void useMarketplaceStore.getState().loadCommunityListing(id, true)}
          />
        ) : (
          <ListingSkeleton />
        )}
      </ListingFrame>
    )
  }
  if (page.listing.state !== 'listed') {
    return (
      <ListingFrame back={back} label={backLabel}>
        <Unlisted id={id} takenDown={page.listing.state === 'taken-down'} back={back} />
      </ListingFrame>
    )
  }
  const kindCrumb = (() => {
    switch (page.listing.listing.kind) {
      case 'agent-plugin':
      case 'plugin':
        return { label: t('page.tabs.plugins'), tab: 'plugins' as const }
      case 'workflow':
        return { label: t('page.tabs.workflow'), tab: 'workflow' as const }
      case 'skill':
        return { label: t('page.tabs.skills'), tab: 'skills' as const }
      case 'theme':
      case 'avatar-pack':
        return { label: t('page.tabs.themes'), tab: 'themes' as const }
      case 'mcp-server':
        return { label: t('sections.mcp'), tab: 'mcp' as const }
    }
  })()
  return (
    <ListingFrame
      back={back}
      label={backLabel}
      crumb={kindCrumb.label}
      onCrumb={() =>
        openMarketplace({
          tab: tab === 'installed' ? 'installed' : kindCrumb.tab,
        })
      }
      rise
    >
      <Listed
        listing={page.listing.listing}
        server={page.listing.server}
        bundle={page.listing.bundle}
        icon={page.listing.icon ?? null}
        themeImage={page.listing.themeImage ?? null}
        tab={tab}
        back={back}
      />
    </ListingFrame>
  )
}

/**
 * One of the account's own listings as other people see it, read from the service like any
 * listing and shown as what the owner's own record says others get.
 */
export function CommunityPreviewPage({ id, tab }: { id: string; tab: MarketplaceTab }) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const store = usePublishedStore()
  const published = store((s) => s.published)
  useEffect(() => {
    if (!store.getState().published) void store.getState().load()
  }, [store])
  const mine = published?.mine?.listings.find((l) => l.id === id) ?? null
  const page = useCommunityListing(id, true)
  const own = () =>
    backTo({ kind: 'marketplace', item: publishedItem(id), tab: 'published' }, () =>
      openMarketplace({ item: publishedItem(id), tab: 'published', restoreScroll: true }),
    )
  const frame = (line: string | null, children: ReactNode) => (
    <ListingFrame back={own} banner={<PreviewBar line={line} back={own} />} rise>
      {children}
    </ListingFrame>
  )
  if (!mine) {
    return frame(
      null,
      published ? <Gone title={t('published.listing.missingTitle')} /> : <ListingSkeleton />,
    )
  }
  if (mine.takenDown) {
    return frame(
      t('community.preview.takenDown'),
      <Gone title={t('community.takenDownTitle')} text={t('community.takenDown')} />,
    )
  }
  if (mine.visibility === 'private') {
    return frame(
      null,
      <Gone title={t('community.preview.private')} text={t('community.preview.privateText')} />,
    )
  }
  const line = t(
    mine.visibility === 'unlisted' ? 'community.preview.unlisted' : 'community.preview.public',
  )
  if (page.listing?.state !== 'listed') {
    return frame(
      line,
      page.error ? (
        <ListingProblem
          title={t('community.readFailed')}
          text={page.error}
          retry={() => void useMarketplaceStore.getState().loadCommunityListing(id, true)}
        />
      ) : (
        <ListingSkeleton />
      ),
    )
  }
  return frame(
    line,
    <Listed
      listing={page.listing.listing}
      server={page.listing.server}
      bundle={page.listing.bundle}
      icon={page.listing.icon ?? null}
      themeImage={page.listing.themeImage ?? null}
      tab={tab}
      back={own}
      preview
    />,
  )
}

/** The bar over a preview: whose view it is, why, and the way back to the owner's page. */
function PreviewBar({ line, back }: { line: string | null; back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="k-mkt-preview" role="status">
      <Icon icon={ViewIcon} size={16} />
      <span className="k-mkt-preview__text">
        <b>{t('community.preview.title')}</b>
        {line && <small>{line}</small>}
      </span>
      <Button
        size="sm"
        variant="secondary"
        icon={<Icon icon={ArrowLeft01Icon} size={14} />}
        onClick={back}
      >
        {t('community.preview.back')}
      </Button>
    </div>
  )
}

function Gone({ title, text }: { title: string; text?: string }) {
  return (
    <div className="ui-as-empty">
      <b className="ui-as-empty__title">{title}</b>
      {text && <p className="ui-as-empty__text">{text}</p>}
    </div>
  )
}

/** Install as others would see it, drawn but off, since the owner previews and installs elsewhere. */
function PreviewInstall({ listing }: { listing: MarketListing }) {
  const { t } = useTranslation('marketplace')
  if (listing.kind === 'plugin' || listing.installable === false) return null
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} />}>
        <Button disabled>
          {listing.kind === 'skill' || listing.kind === 'workflow'
            ? t('row.add')
            : t('row.install')}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t('community.preview.installOff')}</TooltipContent>
    </Tooltip>
  )
}

function ListingProblem({
  title,
  text,
  retry,
}: {
  title: string
  text: string
  retry?: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <div className="ui-as-empty">
      <b className="ui-as-empty__title">{title}</b>
      <p className="ui-as-empty__text">{text}</p>
      {retry && (
        <Button
          size="md"
          variant="secondary"
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={retry}
        >
          {t('actions.retry')}
        </Button>
      )}
    </div>
  )
}

/** A listing taken down or gone: what is installed of it stays, with its controls. */
function Unlisted({ id, takenDown, back }: { id: string; takenDown: boolean; back: () => void }) {
  const { t, i18n } = useTranslation('marketplace')
  const { useSettingsStore } = useHostScope()
  const key = kettuId(id)
  const skill = useSettingsStore((s) => s.settings.marketplace.skills.find((x) => x.id === key))
  const server = useSettingsStore((s) => s.settings.marketplace.mcp.find((x) => x.id === key))
  const plugin = usePluginOfListing(id)
  const theme = useThemesStore((s) =>
    s.state.installed.find((x) => x.marketplace?.listingId === id),
  )
  const name = skill
    ? displayTitle(skill.name)
    : plugin
      ? pluginTitle(plugin.contents, i18n.language)
      : (server?.title ?? theme?.theme.name ?? null)
  return (
    <>
      <ListingProblem
        title={takenDown ? t('community.takenDownTitle') : t('community.goneTitle')}
        text={
          name
            ? t(takenDown ? 'community.takenDownKept' : 'community.goneKept', { name })
            : takenDown
              ? t('community.takenDown')
              : t('community.gone')
        }
      />
      {(skill || server || plugin || theme) && (
        <div className="k-mkt-head__act k-mkt-unlisted">
          {plugin && <PluginControls plugin={plugin} onRemoved={back} />}
          {skill && <KeptSkillControls skill={skill} onRemoved={back} />}
          {server &&
            (oauthFlow(server.spec) ? (
              <ConnectionControls server={server} onRemoved={back} />
            ) : (
              <KeptControls server={server} onUninstalled={back} />
            ))}
          {theme && (
            <Button
              size="md"
              variant="secondary"
              onClick={() => openMarketplace({ tab: 'installed', subtab: 'themes', hostId: null })}
            >
              {t('themes.manageInstalled')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}

function Listed({
  listing,
  server,
  bundle,
  icon,
  themeImage = null,
  tab,
  back,
  preview = false,
}: {
  listing: MarketListing
  server: CatalogServer | null
  bundle: BundleRef | null
  /** A plugin's icon as the host's data URL. */
  icon: string | null
  /** A theme listing's preview image as the host's data URL. */
  themeImage?: string | null
  tab: MarketplaceTab
  back: () => void
  /** As others see it: no sign of the owner, nothing installed here, Install and Report off. */
  preview?: boolean
}) {
  if (listing.kind === 'theme') {
    return (
      <ThemeListingPage
        listing={listing}
        themeImage={themeImage}
        tab={tab}
        back={back}
        preview={preview}
      />
    )
  }
  return (
    <ListedOther
      listing={listing}
      server={server}
      bundle={bundle}
      icon={icon}
      tab={tab}
      back={back}
      preview={preview}
    />
  )
}

function ListedOther({
  listing,
  server,
  bundle,
  icon,
  tab,
  back,
  preview = false,
}: {
  listing: MarketListing
  server: CatalogServer | null
  bundle: BundleRef | null
  icon: string | null
  tab: MarketplaceTab
  back: () => void
  preview?: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const installsLabel = useInstallsLabel()
  const [reporting, setReporting] = useState(false)
  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const id = kettuId(listing.id)
  const keptMcp = scope.useSettingsStore((state) =>
    state.settings.marketplace.mcp.find((s) => s.id === id),
  )
  const connecting = scope.useMarketplaceStore((state) => state.connecting[id])
  const showMultiHost =
    !preview &&
    isMultiHost &&
    listing.kind !== 'plugin' &&
    listing.installable !== false &&
    (listing.kind !== 'mcp-server' || Boolean(server || bundle))
  const keptPage = !preview && !showMultiHost && !connecting?.fresh ? keptMcp : undefined
  const busy = useBusy(busyKey('community', listing.id))
  const pluginInstall = usePluginInstall()
  const [mcpDialogTarget, setMcpDialogTarget] = useState<{
    open: boolean
    hostIds: (string | null)[]
  }>({ open: false, hostIds: [] })

  const multiSkill = useMultiHostSkillStatus(
    id,
    undefined,
    showMultiHost && listing.kind === 'skill',
  )
  const multiWorkflow = useMultiHostWorkflowStatus(
    listing.id,
    showMultiHost && listing.kind === 'workflow',
  )
  const multiPlugin = useMultiHostPluginStatus(
    listing.id,
    showMultiHost && listing.kind === 'agent-plugin',
  )
  const multiMcp = useMultiHostMcpStatus(
    id,
    server?.spec ?? null,
    showMultiHost && listing.kind === 'mcp-server',
  )

  // Load workflow YAML preview when viewing a workflow listing so Facts & Flow stay in sync.
  const workflowPreview = useListingFlow(listing, listing.kind === 'workflow')
  const installedPlugin = usePluginOfListing(
    !preview && listing.kind === 'agent-plugin' ? listing.id : null,
  )

  if (keptPage) {
    const standing = {
      state: 'listed' as const,
      current: listing.version,
      versions: listing.versions,
    }
    const update = updateFor(standing, keptPage.version)
    const updateAction =
      update && !server && bundle ? (
        <BundleUpdateButton kept={keptPage} version={update} />
      ) : update && server ? (
        <UpdateButton
          version={update}
          busy={busy}
          onClick={() => void updateCommunityServer(scope, keptPage, server)}
        />
      ) : undefined
    return (
      <McpInstalledPage
        server={keptPage}
        listing={fromKept(keptPage)}
        tile={<ItemTile subject={communitySubject({ ...listing, icon })} size="big" />}
        publisherLabel={formatPublisherLabel(listing.handle, listing.official)}
        verified={listing.official}
        extraAction={updateAction}
        back={back}
      />
    )
  }

  const publisherName = formatPublisherLabel(listing.handle, listing.official)
  const kindKey = KIND[listing.kind]
  const installsText =
    listing.visibility === 'private'
      ? null
      : listing.installs > 0
        ? installsLabel(listing.installs)
        : null
  const updated = Date.parse(listing.updatedAt)
  const formatUpdated = (ts: number) => {
    const label = mediumAgo(ts)
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : label
  }

  const ofAdds = (label: string) =>
    listing.adds?.find((group) => group.label === label)?.items ?? []
  const pluginHasScript = addsTags(listing.adds).some((tag) => tag.kind === 'script')
  const pluginScriptPerms = ofAdds('script')

  const wf = workflowPreview.flow?.workflow ?? null
  const localizedListing =
    !preview && listing.kind === 'agent-plugin'
      ? mergeCommunityLocales(listing, pluginContentsLocales(installedPlugin?.contents))
      : listing
  const localizedName =
    listing.kind === 'workflow'
      ? communityWorkflowName(listing, wf, locale)
      : communityName(localizedListing, locale)
  const localizedDescription =
    listing.kind === 'workflow'
      ? communityWorkflowDescription(listing, wf, locale)
      : communityDescription(localizedListing, locale)
  const resolvedAbout = resolveCommunityAbout(localizedListing, locale)
  const wfStepCount = wf ? wf.steps.length : ofAdds('steps').length
  const wfWaitCount = wf ? wf.steps.filter(waitsForYou).length : ofAdds('waits').length
  const wfTools = [...ofAdds('servers'), ...ofAdds('skills')]

  const PLUGIN_ADD_ICONS: Readonly<Record<string, IconSvgElement>> = {
    botChannels: Message01Icon,
    channels: Notification01Icon,
    settings: Settings01Icon,
    actions: Search01Icon,
    views: LayoutLeftIcon,
    tools: Wrench01Icon,
    servers: PlugSocketIcon,
    skills: SparklesIcon,
  }
  const pluginAddRows: CardListRow[] = (listing.adds ?? [])
    .filter((group) => group.items.length > 0 && group.label !== 'script')
    .map((group) => {
      const titleKey = `redesign.adds.${group.label as 'skills'}` as 'redesign.adds.skills'
      const known =
        group.label === 'skills' ||
        group.label === 'servers' ||
        group.label === 'tools' ||
        group.label === 'views' ||
        group.label === 'actions' ||
        group.label === 'channels' ||
        group.label === 'botChannels' ||
        group.label === 'settings' ||
        group.label === 'commands' ||
        group.label === 'roles' ||
        group.label === 'workflows' ||
        group.label === 'themes' ||
        group.label === 'templates'
      return {
        key: group.label,
        icon: PLUGIN_ADD_ICONS[group.label] ?? SparklesIcon,
        title: known ? t(titleKey) : group.label,
        detail: group.items.join(', '),
      }
    })
  const pluginDomains = pluginScriptPerms
    .filter((p) => p.startsWith('network:'))
    .map((p) => p.slice('network:'.length))
  const hasBotChannels = ofAdds('botChannels').length > 0
  const hasPluginSettings = ofAdds('settings').length > 0
  const hasPluginChannels = ofAdds('channels').length > 0
  const pluginSetupSteps: CardListRow[] =
    listing.kind === 'agent-plugin' && (hasPluginSettings || hasBotChannels || hasPluginChannels)
      ? [
          {
            key: 'step-1',
            stepNumber: 1,
            title: t('itemPage.plugin.setUpStep1Title'),
            detail: t('itemPage.plugin.setUpStep1Detail'),
          },
          {
            key: 'step-2',
            stepNumber: 2,
            title: t('itemPage.plugin.setUpStep2Title'),
            detail: t('itemPage.plugin.setUpStep2Detail'),
          },
          {
            key: 'step-3',
            stepNumber: 3,
            title: t('itemPage.plugin.setUpStep3Title'),
            detail: t('itemPage.plugin.setUpStep3Detail'),
          },
        ]
      : []

  const firstWaitStepName = (() => {
    if (wf) {
      const first = wf.steps.find(waitsForYou)
      return first ? stepName(wf, first.id, locale) : null
    }
    return ofAdds('waits')[0] ?? null
  })()

  const facts: FactItem[] = (() => {
    if (listing.kind === 'workflow') {
      const items: FactItem[] = []
      if (wfStepCount > 0) {
        items.push({
          label: t('redesign.workflow.steps'),
          value: t('workflow.row.steps', { count: wfStepCount }),
        })
      }
      items.push({
        label: t('itemPage.facts.waitsForYou'),
        value:
          wfWaitCount === 0
            ? t('redesign.workflow.decideNone')
            : wfWaitCount === 1
              ? firstWaitStepName
                ? t('itemPage.workflow.waitsAtStep', { step: firstWaitStepName })
                : t('redesign.workflow.decideOnce')
              : t('itemPage.workflow.waitsMany', { count: wfWaitCount }),
      })
      items.push({
        label: t('itemPage.facts.agents'),
        value: <WorksWithValue label={t('itemPage.workflow.anyAgent')} />,
      })
      items.push({
        label: t('listing.facts.version'),
        value: listing.version,
      })
      if (!Number.isNaN(updated)) {
        items.push({ label: t('listing.facts.updated'), value: formatUpdated(updated) })
      }
      return items
    }

    if (listing.kind === 'agent-plugin') {
      const worksWith = hasBotChannels ? (
        t('itemPage.plugin.worksWithBots')
      ) : ofAdds('skills').length > 0 ||
        ofAdds('servers').length > 0 ||
        ofAdds('tools').length > 0 ? (
        <WorksWithValue />
      ) : (
        t('itemPage.plugin.worksWithKettu')
      )
      return [
        { label: t('listing.facts.worksWith'), value: worksWith },
        {
          label: t('redesign.item.runs'),
          value: pluginHasScript ? t('itemPage.runs.sandbox') : t('itemPage.runs.noScript'),
        },
        {
          label: t('itemPage.facts.reaches'),
          value:
            pluginDomains.length > 0
              ? pluginDomains.join(', ')
              : t('itemPage.plugin.reachesNowhere'),
        },
        {
          label: t('listing.facts.version'),
          value: listing.version,
        },
        ...(!Number.isNaN(updated)
          ? [{ label: t('listing.facts.updated'), value: formatUpdated(updated) }]
          : []),
      ]
    }

    if (listing.kind === 'skill') {
      return [
        { label: t('listing.facts.worksWith'), value: <WorksWithValue /> },
        { label: t('redesign.item.runs'), value: t('redesign.skill.textOnly') },
        { label: t('itemPage.facts.source'), value: `@${listing.handle}` },
        {
          label: t('listing.facts.version'),
          value: listing.version,
        },
        ...(!Number.isNaN(updated)
          ? [{ label: t('listing.facts.updated'), value: formatUpdated(updated) }]
          : []),
      ]
    }

    if (listing.kind === 'plugin') {
      return [
        {
          label: t('listing.facts.version'),
          value: listing.version,
        },
        ...(!Number.isNaN(updated)
          ? [{ label: t('listing.facts.updated'), value: formatUpdated(updated) }]
          : []),
      ]
    }

    return [
      { label: t('listing.facts.worksWith'), value: <WorksWithValue /> },
      ...(server
        ? [
            {
              label: t('redesign.item.runs'),
              value: mcpRunsSummary(server.spec, t, publisherName),
            },
            {
              label: t('itemPage.facts.signIn'),
              value: mcpSignInFactText(server.spec, localizedName, t, showMultiHost),
            },
          ]
        : []),
      {
        label: t('listing.facts.version'),
        value: listing.version,
      },
      ...(!Number.isNaN(updated)
        ? [{ label: t('listing.facts.updated'), value: formatUpdated(updated) }]
        : []),
    ]
  })()

  const needs: NeedItem[] = (() => {
    if (listing.kind === 'workflow') {
      const list: NeedItem[] = [
        {
          icon: Tick02Icon,
          title: t('redesign.needs.nothingToSetUp'),
          detail: t('redesign.workflow.runsOnPick'),
          tone: 'ok',
        },
      ]
      if (wfStepCount > 1) {
        list.push({
          icon: UserMultiple02Icon,
          title: t('redesign.workflow.usesAgents'),
          detail: t('redesign.workflow.usesAgentsDetail'),
        })
      }
      if (wfWaitCount > 0) {
        list.push({
          icon: UserIcon,
          title:
            wfWaitCount === 1
              ? t('itemPage.workflow.stopsOnceTitle')
              : t('itemPage.workflow.stopsManyTitle', { count: wfWaitCount }),
          detail:
            wfWaitCount === 1
              ? t('itemPage.workflow.stopsOnceDetail')
              : t('itemPage.workflow.stopsManyDetail'),
        })
      }
      if (wfTools.length > 0) {
        list.push({
          icon: PlugSocketIcon,
          title: t('workflow.needs.tools'),
          detail: wfTools.join(', '),
        })
      }
      return list
    }
    if (listing.kind === 'agent-plugin') {
      return pluginSandboxNeeds(pluginHasScript, pluginScriptPerms, t, {
        hasBotChannels,
        hasSettings: hasPluginSettings,
      })
    }
    if (listing.kind === 'skill') {
      return [
        {
          icon: Tick02Icon,
          title: t('redesign.needs.nothingToSetUp'),
          detail: t('redesign.needs.noSignInDetail'),
          tone: 'ok',
        },
        {
          icon: File02Icon,
          title: t('redesign.needs.instructionsOnly'),
          detail: t('redesign.needs.instructionsOnlyDetail'),
        },
      ]
    }
    if (server) return mcpNeedsFromSpec(server.spec, localizedName, t, showMultiHost)
    return []
  })()

  const overflowItems = [
    ...(listing.kind === 'workflow' && !preview
      ? [
          {
            label: t('workflow.addForReview'),
            icon: ViewIcon,
            disabled: busy,
            onSelect: () => !busy && void addCommunityWorkflow(scope, listing, { tab, stay: true }),
          },
        ]
      : []),
    ...(preview || !listing.mine
      ? [
          {
            label: t('redesign.item.reportProblem'),
            icon: Flag02Icon,
            disabled: preview,
            onSelect: () => setReporting(true),
          },
        ]
      : []),
  ]

  const mcpNeedsDialog = Boolean(server && (oauthFlow(server.spec) || asksFirst(server.spec)))

  const multiConfig = (() => {
    if (!showMultiHost) return null
    if (listing.kind === 'skill') {
      return {
        itemKey: thingKey('skills', id),
        installedKey: (hostId: string | null) =>
          multiSkill.isHostInstalled(hostId) ? thingKey('skills', id) : null,
        summary: multiSkill.summary,
        busy: multiSkill.busy,
        isHostInstalled: multiSkill.isHostInstalled,
        isHostBusy: multiSkill.isHostBusy,
        installedSubtitle: () => t('multiHost.detail.installedReady'),
        onInstallHost: (targetHostId: string | null) =>
          void installSkill(
            scopeOfHost(targetHostId),
            { kind: 'kettu', id: listing.id },
            'all',
            id,
            {
              changeAgents: (installedId) =>
                requestQuickAgents({ kind: 'skill', id: installedId, hostId: targetHostId }),
            },
          ),
        onInstallAllOnline: (hostIds: (string | null)[]) =>
          void runBatchHostInstall(
            localizedName,
            targetHosts,
            hostIds,
            (targetScope, _host, fail) =>
              installSkill(targetScope, { kind: 'kettu', id: listing.id }, 'all', id, {
                silentToast: true,
                silentError: true,
                onError: fail,
              }),
            { key: thingKey('skills', id), kind: 'skills' },
          ),
        onManageHost: (targetHostId: string | null) =>
          openMarketplace({ item: keptItemKey('skill', id), tab, hostId: targetHostId }),
      }
    }
    if (listing.kind === 'workflow') {
      return {
        itemKey: workflowListingKey(listing.id),
        installedKey: (hostId: string | null) =>
          multiWorkflow.isHostInstalled(hostId) ? workflowListingKey(listing.id) : null,
        summary: multiWorkflow.summary,
        busy: multiWorkflow.busy,
        isHostInstalled: multiWorkflow.isHostInstalled,
        isHostBusy: multiWorkflow.isHostBusy,
        installedSubtitle: () => t('multiHost.detail.installedSimple'),
        onInstallHost: (targetHostId: string | null) =>
          void addCommunityWorkflow(scopeOfHost(targetHostId), listing, {
            tab,
            stay: true,
            approve: true,
          }),
        onInstallAllOnline: (hostIds: (string | null)[]) =>
          void runBatchHostInstall(
            localizedName,
            targetHosts,
            hostIds,
            async (targetScope, _host, fail) => {
              const outcome = await addCommunityWorkflow(targetScope, listing, {
                tab,
                stay: true,
                approve: true,
                silentSuccess: true,
                silentError: true,
                onError: fail,
              })
              return outcome === 'updated'
            },
            { key: workflowListingKey(listing.id), kind: 'workflows' },
          ),
        onManageHost: (targetHostId: string | null) => {
          const wfId = multiWorkflow.workflowIdForHost(targetHostId)
          if (wfId) {
            openMarketplace({
              item: itemKey({ kind: 'workflow', id: wfId }),
              tab,
              hostId: targetHostId,
            })
          }
        },
      }
    }
    if (listing.kind === 'agent-plugin') {
      return {
        itemKey: pluginListingKey(listing.id),
        installedKey: (hostId: string | null) =>
          multiPlugin.isHostInstalled(hostId) ? pluginListingKey(listing.id) : null,
        summary: multiPlugin.summary,
        busy: multiPlugin.busy,
        isHostInstalled: multiPlugin.isHostInstalled,
        isHostBusy: multiPlugin.isHostBusy,
        installedSubtitle: () => t('multiHost.detail.installedSimple'),
        onInstallHost: (targetHostId: string | null) =>
          void pluginInstall.start(
            { kind: 'kettu', id: listing.id },
            {
              scope: scopeOfHost(targetHostId),
              meta: { publisher: listing.handle, official: listing.official },
            },
          ),
        onInstallAllOnline: (hostIds: (string | null)[]) =>
          installOnComputers(pluginInstall, { kind: 'kettu', id: listing.id }, hostIds, {
            publisher: listing.handle,
            official: listing.official,
          }),
        onManageHost: (targetHostId: string | null) => {
          const pluginId = multiPlugin.pluginIdForHost(targetHostId)
          if (pluginId) openPluginPage(pluginId, { tab, hostId: targetHostId })
        },
      }
    }
    if (listing.kind === 'mcp-server') {
      return {
        itemKey: thingKey('mcp', server?.id ?? id),
        installedKey: (hostId: string | null) => {
          const matched = multiMcp.matchedIdForHost(hostId)
          return matched ? thingKey('mcp', matched) : null
        },
        summary: multiMcp.summary,
        busy: multiMcp.busy,
        isHostInstalled: multiMcp.isHostInstalled,
        isHostBusy: multiMcp.isHostBusy,
        installedSubtitle: () => t('multiHost.detail.installedReady'),
        onInstallHost: (targetHostId: string | null) => {
          if (server) {
            if (mcpNeedsDialog) {
              setMcpDialogTarget({ open: true, hostIds: [targetHostId] })
              return
            }
            void installServer(
              scopeOfHost(targetHostId),
              server,
              'all',
              {},
              {
                changeAgents: () =>
                  requestQuickAgents({ kind: 'mcp', id: server.id, hostId: targetHostId }),
              },
            )
            return
          }
          // Bundle installs ask for host-specific paths/values on the host-targeted listing page.
          openMarketplace({
            item: itemKey({ kind: 'community', id: listing.id }),
            tab,
            hostId: targetHostId,
          })
        },
        // A bundle asks for values on its own page, one computer at a time.
        item: server ? undefined : { oneAtATime: true },
        onInstallAllOnline: (hostIds: (string | null)[]) => {
          if (!server) return
          if (mcpNeedsDialog) {
            setMcpDialogTarget({ open: true, hostIds })
            return
          }
          void runBatchHostInstall(
            localizedName,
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
        },
        onManageHost: (targetHostId: string | null) => {
          const matchedId = multiMcp.matchedIdForHost(targetHostId)
          if (matchedId) {
            openMarketplace({ item: keptItemKey('mcp', matchedId), tab, hostId: targetHostId })
          }
        },
      }
    }
    return null
  })()

  return (
    <>
      <ItemHero
        tile={<ItemTile subject={communitySubject({ ...listing, icon })} size="big" />}
        name={localizedName}
        publisher={publisherName}
        verified={listing.official}
        kindLabel={t(`kind.${kindKey}`)}
        installs={installsText}
        description={localizedDescription}
        actions={
          <>
            {preview ? (
              <PreviewInstall listing={listing} />
            ) : multiConfig ? (
              <MultiHostInstallAction
                itemName={localizedName}
                summary={multiConfig.summary}
                busy={multiConfig.busy}
                size="md"
                heroPrimary
                item={multiConfig.item}
                onInstallHost={multiConfig.onInstallHost}
                onInstallAllOnline={multiConfig.onInstallAllOnline}
              />
            ) : (
              <Actions listing={listing} server={server} bundle={bundle} tab={tab} back={back} />
            )}
            {overflowItems.length > 0 && (
              <Dropdown
                align="end"
                items={overflowItems}
                trigger={({ open, toggle }) => (
                  <Button
                    size="md"
                    variant="ghost"
                    icon={<Icon icon={MoreHorizontalIcon} size={16} />}
                    aria-label={t('listing.more', { name: localizedName })}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={toggle}
                  />
                )}
              />
            )}
          </>
        }
      />

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        <div className="mx-main">
          {listing.kind === 'workflow' && (
            <WorkflowFlowSection
              listing={listing}
              flow={workflowPreview.flow}
              error={workflowPreview.error}
              retry={workflowPreview.retry}
            />
          )}

          {listing.kind === 'agent-plugin' && pluginAddRows.length > 0 && (
            <ItemCardList heading={t('itemPage.plugin.whatItAdds')} items={pluginAddRows} />
          )}

          {listing.kind === 'agent-plugin' && pluginSetupSteps.length > 0 && (
            <ItemCardList heading={t('itemPage.plugin.setUpHeading')} items={pluginSetupSteps} />
          )}

          {listing.kind === 'mcp-server' && server && (
            <TryAskingSection prompts={mcpExamplePrompts(server.id, localizedName, t)} />
          )}

          {listing.kind === 'skill' && (
            <>
              <section>
                <h2>{t('redesign.skill.whenAgentsUse')}</h2>
                <p className="mx-prose">{t('skill.howItWorks')}</p>
              </section>
              <TryAskingSection prompts={skillExamplePrompts(localizedName, t)} />
            </>
          )}

          {resolvedAbout && (
            <section>
              <div className="mx-about-head">
                <h2>
                  {listing.kind === 'workflow'
                    ? t('itemPage.workflow.whenToUse')
                    : t('redesign.item.about')}
                </h2>
                {resolvedAbout.englishFallback && (
                  <span className="mx-pill" title={t('redesign.item.originalLanguageHint')}>
                    {t('redesign.item.originalEnglish')}
                  </span>
                )}
              </div>
              <p
                className="mx-prose mx-prose--pre"
                lang={resolvedAbout.englishFallback ? 'en' : undefined}
              >
                {cleanItemCopy(resolvedAbout.text)}
              </p>
            </section>
          )}

          {listing.kind === 'mcp-server' &&
            (server ? (
              <section>
                <ServerRuns listing={listing} server={server} />
              </section>
            ) : bundle ? (
              <section>
                <BundleRuns listing={listing} bundle={bundle} />
              </section>
            ) : (
              <p className="k-mkt-section-note">{t('community.cannotRun')}</p>
            ))}

          <Related listing={listing} tab={tab} />
        </div>

        <aside className="mx-side">
          {multiConfig && (
            <ComputerRail
              itemKey={multiConfig.itemKey}
              facts={multiConfig.item ?? {}}
              installedKey={multiConfig.installedKey}
              isBusy={multiConfig.isHostBusy}
              onInstall={multiConfig.onInstallHost}
              onManage={multiConfig.onManageHost}
            />
          )}
          <BeforeYouInstallBox items={needs} />
          <PublisherBox
            name={publisherName}
            verified={listing.official}
            subtitle={
              listing.official
                ? `@${listing.handle} · ${t('itemPage.officialPublisher')}`
                : `@${listing.handle}`
            }
            onOpenPublisher={
              preview
                ? undefined
                : () => openMarketplace({ item: publisherItem(listing.handle), tab })
            }
            onReport={preview || !listing.mine ? () => setReporting(true) : undefined}
            reportDisabled={preview}
          />
        </aside>
      </div>

      {!preview && (
        <ReportDialog
          listing={{ id: listing.id, name: localizedName }}
          open={reporting}
          onOpenChange={setReporting}
        />
      )}
      {showMultiHost && server && mcpNeedsDialog && (
        <McpInstallDialog
          server={server}
          initialHostIds={mcpDialogTarget.hostIds}
          open={mcpDialogTarget.open}
          onOpenChange={(openNext) => setMcpDialogTarget((prev) => ({ ...prev, open: openNext }))}
        />
      )}
      {pluginInstall.dialogs}
    </>
  )
}

/** Related listings of the same kind, rendered as single-column Discover rows inside the main column. */
function Related({ listing, tab }: { listing: MarketListing; tab: MarketplaceTab }) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const items = useMarketplaceStore(
    useShallow((s) => s.communityPages[communityScopeKey({})]?.items ?? []),
  )
  const others = items.filter((item) => item.id !== listing.id)
  const sameKind = others.filter((item) => item.kind === listing.kind)
  const shown = (sameKind.length > 0 ? sameKind : others).slice(0, 3)
  if (shown.length === 0) return null
  const heading =
    listing.kind === 'agent-plugin' || listing.kind === 'plugin'
      ? t('itemPage.morePlugins')
      : listing.kind === 'workflow'
        ? t('itemPage.moreWorkflows')
        : listing.kind === 'skill'
          ? t('itemPage.moreSkills')
          : listing.kind === 'theme'
            ? t('itemPage.moreThemes')
            : t('itemPage.moreLikeThis')
  return (
    <SingleColumnMoreSection heading={heading}>
      {shown.map((item, idx) => (
        <DiscoverEntryItem
          key={item.id}
          entry={{
            kind: 'community',
            key: `community:${item.id}`,
            title: item.name,
            subject: communitySubject(item),
            item,
          }}
          tab={tab}
          variant="row"
          first={idx === 0}
        />
      ))}
    </SingleColumnMoreSection>
  )
}

/** A workflow listing's flow as the host read it from its current version, or why it has none. */
function useListingFlow(listing: MarketListing, enabled: boolean) {
  const scope = useHostScope()
  const [read, setRead] = useState<{
    key: string
    flow: CommunityWorkflow | null
    error: string | null
  } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const { id, version } = listing
  const key = `${id}|${version}|${attempt}`
  useEffect(() => {
    if (!enabled) return
    let live = true
    scope
      .request('market.communityWorkflow', { id })
      .then((flow) => live && setRead({ key, flow, error: null }))
      .catch(
        (failure: unknown) => live && setRead({ key, flow: null, error: errorMessage(failure) }),
      )
    return () => {
      live = false
    }
  }, [scope, id, key, enabled])
  const current = read?.key === key ? read : null
  return {
    flow: current?.flow ?? null,
    error: current?.error ?? null,
    retry: () => setAttempt((n) => n + 1),
  }
}

function WorkflowFlowSection({
  listing,
  flow,
  error,
  retry,
}: {
  listing: MarketListing
  flow: CommunityWorkflow | null
  error: string | null
  retry: () => void
}) {
  const { t } = useTranslation('marketplace')
  const of = (label: string) => listing.adds?.find((group) => group.label === label)?.items ?? []
  const workflow = flow?.workflow ?? null
  const waiting = flow === null && error === null

  if (waiting) {
    return (
      <section>
        <h2>{t('redesign.workflow.howItRuns')}</h2>
        <div className="k-flow-card" aria-busy>
          <FlowSkeleton />
        </div>
      </section>
    )
  }
  if (workflow) {
    return <WorkflowStepsStrip workflow={workflow} />
  }
  return (
    <section>
      <h2>{t('redesign.workflow.howItRuns')}</h2>
      <ListedSteps
        steps={of('steps')}
        waits={of('waits')}
        reason={error ?? flow?.problem ?? ''}
        retry={error ? retry : undefined}
      />
    </section>
  )
}

/**
 * The fallback for a flow that cannot be drawn: the step names in the order the listing gives
 * them, those that wait for the user marked, and nothing the listing does not say.
 */
function ListedSteps({
  steps,
  waits,
  reason,
  retry,
}: {
  steps: string[]
  waits: string[]
  reason: string
  retry?: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <div className="k-flow-fallback">
      <p className="k-flow-fallback__note" role="status">
        <Icon icon={InformationCircleIcon} size={14} />
        <span>
          {steps.length > 0 ? t('workflow.preview.listed') : t('workflow.preview.none')}{' '}
          {reason && <span data-selectable="">{t('workflow.preview.reason', { reason })}</span>}
        </span>
        {retry && (
          <Button
            size="md"
            variant="ghost"
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={retry}
          >
            {t('common:actions.retry')}
          </Button>
        )}
      </p>
      {steps.length > 0 && (
        <ol className="k-mkt-list k-flow-steps">
          {steps.map((name, index) => (
            <li key={index} className="k-flow-steps__step">
              <span className="k-flow-steps__n" aria-hidden>
                {index + 1}
              </span>
              <span className="k-flow-steps__text">
                <span className="k-flow-steps__name">
                  <b>{name}</b>
                  {waits.includes(name) && (
                    <span className="k-workflow-you">{t('workflow.row.waitsHere')}</span>
                  )}
                </span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/** A bundle's page: what it runs once installed, before that how it installs. */
function BundleRuns({ listing, bundle }: { listing: MarketListing; bundle: BundleRef }) {
  const { i18n } = useTranslation('marketplace')
  const { useSettingsStore } = useHostScope()
  const kept = useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === kettuId(listing.id)),
  )
  return kept ? (
    <>
      <Runs spec={kept.spec} serverId={kept.id} service={communityName(listing, i18n.language)} />
      <RunSettings server={kept} />
    </>
  ) : (
    <BundleNote bundle={bundle} />
  )
}

function ServerRuns({ listing, server }: { listing: MarketListing; server: CatalogServer }) {
  const { i18n } = useTranslation('marketplace')
  const { useSettingsStore } = useHostScope()
  const kept = useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((x) => x.id === kettuId(listing.id)),
  )
  return (
    <>
      <Runs
        spec={kept?.spec ?? server.spec}
        serverId={kept?.id ?? null}
        service={communityName(listing, i18n.language)}
      />
      {kept && <RunSettings server={kept} />}
    </>
  )
}

/** Install, or the item's controls once installed, with Update when the listing has a newer version. */
function Actions({
  listing,
  server,
  bundle,
  tab,
  back,
}: {
  listing: MarketListing
  server: CatalogServer | null
  bundle: BundleRef | null
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useSettingsStore } = scope
  const id = kettuId(listing.id)
  const skill = useSettingsStore((s) => s.settings.marketplace.skills.find((x) => x.id === id))
  const kept = useSettingsStore((s) => s.settings.marketplace.mcp.find((x) => x.id === id))
  const busy = useBusy(busyKey('community', listing.id))
  const skillBusy = useBusy(busyKey('skill', id))
  const mcpBusy = useBusy(busyKey('mcp', id))
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false)
  const standing = {
    state: 'listed' as const,
    current: listing.version,
    versions: listing.versions,
  }

  if (listing.kind === 'plugin' || listing.installable === false) return null
  if (listing.kind === 'agent-plugin') return <PluginListingAction listing={listing} back={back} />

  if (listing.kind === 'skill') {
    const update = skill ? updateFor(standing, skill.version) : null
    return skill ? (
      <>
        {update && (
          <UpdateButton
            version={update}
            busy={busy}
            onClick={() => void updateCommunitySkill(scope, skill)}
          />
        )}
        <KeptSkillControls skill={skill} onRemoved={back} compact={!!update} />
      </>
    ) : (
      <Button
        size="md"
        variant="primary"
        loading={skillBusy}
        onClick={() =>
          !skillBusy &&
          void installSkill(scope, { kind: 'kettu', id: listing.id }, 'all', id, {
            changeAgents: (installedId) =>
              requestQuickAgents({ kind: 'skill', id: installedId, hostId: scope.hostId }),
          })
        }
      >
        {skillBusy ? t('install.installing') : t('row.install')}
      </Button>
    )
  }

  if (listing.kind === 'workflow') {
    return (
      <Button
        size="md"
        variant="primary"
        loading={busy}
        onClick={() =>
          !busy && void addCommunityWorkflow(scope, listing, { tab, stay: true, approve: true })
        }
      >
        {busy ? t('install.installing') : t('row.install')}
      </Button>
    )
  }

  if (listing.kind !== 'mcp-server') return null
  if (!server && bundle) {
    if (!kept) return <BundleInstallButton listing={listing} />
    const update = updateFor(standing, kept.version)
    return (
      <McpInstalledHeaderActions
        server={kept}
        extra={update ? <BundleUpdateButton kept={kept} version={update} /> : undefined}
      />
    )
  }
  if (!server) return null
  if (!kept) {
    const needsDialog = Boolean(oauthFlow(server.spec) || asksFirst(server.spec))
    return (
      <>
        <Button
          size="md"
          variant="primary"
          loading={mcpBusy}
          onClick={() => {
            if (needsDialog) {
              setMcpDialogOpen(true)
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
          }}
        >
          {t('row.install')}
        </Button>
        {needsDialog && (
          <McpInstallDialog server={server} open={mcpDialogOpen} onOpenChange={setMcpDialogOpen} />
        )}
      </>
    )
  }
  const update = updateFor(standing, kept.version)
  return (
    <McpInstalledHeaderActions
      server={kept}
      extra={
        update ? (
          <UpdateButton
            version={update}
            busy={false}
            onClick={() => void updateCommunityServer(scope, kept, server)}
          />
        ) : undefined
      }
    />
  )
}

function UpdateButton({
  version,
  busy,
  onClick,
}: {
  version: string
  busy: boolean
  onClick: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <Button loading={busy} onClick={() => !busy && onClick()}>
      {busy ? t('community.updating') : t('community.update', { version })}
    </Button>
  )
}

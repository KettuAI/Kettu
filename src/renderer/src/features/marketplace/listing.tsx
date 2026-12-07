import { McpInstalledHeaderActions, McpServerPageBody } from './mcp-server-page'
// A server's listing: what it is and who publishes it, Install or its controls once installed,
// the facts, what it runs and the values it needs, its links, and a few servers like it.

import { useState } from 'react'
import {
  CommandLineIcon,
  Copy01Icon,
  Delete02Icon,
  Key01Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  Shield01Icon,
  SlidersHorizontalIcon,
  Tick02Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { specInputs, specRuns, type MarketServer, type McpSpec } from '@shared/marketplace'
import { backTo } from '@renderer/app/history'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { mediumAgo } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  openMarketplace,
  openSession,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
  type SessionView,
} from '@renderer/stores/view'
import { installServer, setServerOn } from './actions'
import { CommunityListingPage, CommunityPreviewPage } from './community'
import { AgentsDialog, KeysDialog, UninstallDialog } from './dialogs'
import { useConnectFlow, useConnectionText, useInstalling, useMatchedServer } from './hooks'
import { McpInstallDialog } from './install-dialogs'
import { backLabelForTab, mcpNeedsFromSpec, mcpRunsSummary } from './item-page-model'
import {
  BeforeYouInstallBox,
  ItemFactsStrip,
  ItemHero,
  PublisherBox,
  WorksWithValue,
} from './item-page-parts'
import { McpDiscoverCard } from './market-card'
import { requestQuickAgents } from './quick-agents'
import {
  asksFirst,
  catalogEntry,
  findListing,
  oauthFlow,
  parseItem,
  relatedServers,
  type Listing,
} from './model'
import { ListingFrame, ListingSkeleton, Missing } from './parts'
import { BuiltinServerPage } from './builtin'
import { NativePluginHome } from './native-plugin-home'
import { parseNativePluginItemKey } from './native-plugin-hooks'
import { FromPlugin } from './plugin-ui'
import { PluginHome } from './plugin-home'
import { usePluginItemOff, usePluginOfListing } from './plugin-hooks'
import { isPluginItem } from './plugin-model'
import { PublishedListingPage } from './published-listing'
import { KETTU_ITEM, previewIdOf, publishedIdOf } from './published-keys'
import { OfficialBadge } from './rows'
import { SkillListing } from './skills'
import { useListingWorkflow } from './workflow-actions'
import { WorkflowListing } from './workflow-listing'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'

/** Who publishes it: the catalog's maker, the user for a server added by hand, else unknown. */
function publisherOf(listing: Listing): string | null {
  if (listing.publisher) return listing.publisher
  return listing.source === 'manual' ? i18n.t('marketplace:listing.addedByYou') : null
}

/** 详情页返回按钮：回到来源目录页（保留原 tab、subtab 与主机作用域，并恢复目录滚动位置）。 */
function leave(
  tab: MarketplaceTab,
  hostId?: string | null,
  subtab?: MarketplaceInstalledTab,
): void {
  backTo(
    {
      kind: 'marketplace',
      ...(tab !== 'all' ? { tab } : {}),
      ...(tab === 'installed' && subtab && subtab !== 'overview' ? { subtab } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    () =>
      openMarketplace({
        tab,
        hostId,
        ...(tab === 'installed' ? { subtab } : {}),
        restoreScroll: true,
      }),
  )
}

/** A plugin page's Back to the session whose side panel opened it. */
function returnTo(session: SessionView): void {
  backTo(session, () => openSession(session.sessionId, session.projectPath))
}

/**
 * A listing by its view's `item`: a plugin's, an MCP server's, a skill's or a workflow's. A plugin
 * page opened `from` a session's side panel goes back to that session.
 */
export function ListingPage({
  item,
  tab,
  subtab,
  hostId,
  from,
}: {
  item: string
  tab: MarketplaceTab
  subtab?: MarketplaceInstalledTab
  hostId?: string | null
  from?: SessionView
}) {
  const { t } = useTranslation('marketplace')
  const ref = parseItem(item)
  const back = () => leave(tab, hostId, subtab)
  if (item === KETTU_ITEM) return <BuiltinServerPage tab={tab} back={back} />
  const publishedId = publishedIdOf(item)
  if (publishedId) return <PublishedListingPage id={publishedId} back={back} />
  const previewId = previewIdOf(item)
  if (previewId) return <CommunityPreviewPage id={previewId} tab={tab} />
  const nativeId = parseNativePluginItemKey(item)
  if (nativeId) return <NativePluginHome id={nativeId} back={back} />
  if (ref?.kind === 'plugin') {
    return from ? (
      <PluginHome
        id={ref.id}
        tab={tab}
        back={() => returnTo(from)}
        backLabel={t('listing.backToSession')}
      />
    ) : (
      <PluginHome id={ref.id} tab={tab} back={back} />
    )
  }
  if (ref?.kind === 'skill') return <SkillListing id={ref.id} tab={tab} back={back} />
  if (ref?.kind === 'workflow') return <WorkflowListing id={ref.id} tab={tab} back={back} />
  if (ref?.kind === 'community') return <CommunityPage id={ref.id} tab={tab} back={back} />
  if (ref?.kind === 'mcp') return <McpListing id={ref.id} tab={tab} back={back} />
  return (
    <ListingFrame back={back}>
      <Missing back={back} />
    </ListingFrame>
  )
}

/**
 * A listing of the Kettu Marketplace; once its workflow is in the library, that workflow's page,
 * and once its plugin is installed, the plugin's page in its place.
 */
function CommunityPage({ id, tab, back }: { id: string; tab: MarketplaceTab; back: () => void }) {
  const workflow = useListingWorkflow(id)
  const plugin = usePluginOfListing(id)
  if (workflow) return <WorkflowListing id={workflow.id} tab={tab} back={back} />
  if (plugin) return <PluginHome id={plugin.id} tab={tab} back={back} />
  return <CommunityListingPage id={id} tab={tab} back={back} />
}

function McpListing({ id, tab, back }: { id: string; tab: MarketplaceTab; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore, useSettingsStore } = scope
  const kept = useSettingsStore((s) => s.settings.marketplace.mcp)
  const catalog = useMarketplaceStore((s) => s.catalog)
  useMarketplaceStore((s) => s.search)
  const loading = useMarketplaceStore((s) => s.catalogLoading || (!s.catalog && !s.catalogError))
  const listing = findListing(scope, id, kept)
  const entry = catalogEntry(scope, id)
  const server = useMatchedServer(id, entry?.spec)
  const installing = useConnectFlow(server?.id ?? id)
  const busy = useInstalling(id)
  const [installOpen, setInstallOpen] = useState(false)
  const backLabel = backLabelForTab(tab, t)

  if (!listing) {
    return (
      <ListingFrame back={back} label={backLabel}>
        {loading ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }

  const isInstalled = Boolean(server && !installing?.fresh)
  if (isInstalled && server) {
    return (
      <ListingFrame back={back} label={backLabel} rise>
        <header className="k-mkt-head">
          <ItemTile subject={serverSubject(listing)} size="big" />
          <span className="k-mkt-head__title">
            <span className="k-mkt-head__name">
              <h1>{listing.title}</h1>
              <span className="k-mkt-kind">{t('listing.kind')}</span>
            </span>
            <span className="k-mkt-head__pub">
              {publisherOf(listing)}
              {listing.official && (
                <>
                  <OfficialBadge />
                  <span className="k-mkt-head__trust" aria-hidden>
                    {t('listing.official')}
                  </span>
                </>
              )}
            </span>
            {listing.description && <span className="k-mkt-head__line">{listing.description}</span>}
          </span>
          <span className="k-mkt-head__act">
            <McpInstalledHeaderActions server={server} />
          </span>
        </header>
        <McpServerPageBody server={server} listing={listing} back={back} />
      </ListingFrame>
    )
  }

  const related = relatedServers(id, catalog, 3)
  const needsDialog = Boolean(entry && (oauthFlow(entry.spec) || asksFirst(entry.spec)))
  const updated = listing.updated ? Date.parse(listing.updated) : NaN
  const publisherName = publisherOf(listing) ?? t('listing.registry')
  const facts = [
    { label: t('listing.facts.worksWith'), value: <WorksWithValue /> },
    { label: t('redesign.item.runs'), value: mcpRunsSummary(listing.spec, t) },
    ...(listing.version
      ? [
          {
            label: t('listing.facts.version'),
            value: <span className="mx-mono">{listing.version}</span>,
          },
        ]
      : []),
    ...(!Number.isNaN(updated)
      ? [{ label: t('listing.facts.updated'), value: mediumAgo(updated) }]
      : []),
  ]

  const onInstall = () => {
    if (!entry) return
    if (needsDialog) {
      setInstallOpen(true)
      return
    }
    void installServer(
      scope,
      entry,
      'all',
      {},
      {
        changeAgents: () => requestQuickAgents({ kind: 'mcp', id: entry.id, hostId: scope.hostId }),
      },
    )
  }

  const moreItems = [
    {
      label: t('redesign.item.copyEndpoint'),
      icon: Copy01Icon,
      onSelect: () => {
        void navigator.clipboard.writeText(specRuns(listing.spec)).then(() => {
          toast(t('connect.copied'), undefined, { tone: 'success' })
        })
      },
    },
  ]

  return (
    <ListingFrame back={back} label={backLabel} rise>
      <ItemHero
        tile={<ItemTile subject={serverSubject(listing)} size="big" />}
        name={listing.title}
        publisher={publisherName}
        verified={listing.official}
        kindLabel={t('kind.mcp')}
        description={listing.description}
        actions={
          <>
            {entry && (
              <Button
                size="md"
                variant="primary"
                loading={busy || Boolean(installing && installing.phase !== 'failed')}
                onClick={onInstall}
              >
                {t('row.install')}
              </Button>
            )}
            <Dropdown
              align="end"
              items={moreItems}
              trigger={({ open, toggle }) => (
                <Button
                  size="md"
                  variant="ghost"
                  icon={<Icon icon={MoreHorizontalIcon} size={16} />}
                  aria-label={t('listing.more', { name: listing.title })}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  onClick={toggle}
                />
              )}
            />
          </>
        }
      />

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        <div className="mx-main">
          {listing.description && (
            <>
              <h2>{t('redesign.item.about')}</h2>
              <p className="mx-prose">{listing.description}</p>
            </>
          )}
          <div style={{ marginTop: listing.description ? 24 : 0 }}>
            <Runs spec={listing.spec} serverId={null} service={listing.title} />
          </div>
        </div>

        <aside className="mx-side">
          <BeforeYouInstallBox items={mcpNeedsFromSpec(listing.spec, listing.title, t)} />
          <PublisherBox
            name={publisherName}
            verified={listing.official}
            subtitle={listing.source === 'registry' ? listing.id : null}
            website={listing.website}
            repository={listing.repository}
          />
        </aside>
      </div>

      {related.items.length > 0 && (
        <section className="mx-sec">
          <div className="mx-sec__head">
            <h2>{t('redesign.item.oftenInstalled')}</h2>
          </div>
          <div className="mx-grid">
            {related.items.map((item) => (
              <McpDiscoverCard key={item.id} server={item} tab={tab} />
            ))}
          </div>
        </section>
      )}

      {entry && needsDialog && (
        <McpInstallDialog server={entry} open={installOpen} onOpenChange={setInstallOpen} />
      )}
    </ListingFrame>
  )
}

/** An installed server's controls: Installed, its switch and the menu of what else it takes. */
export function KeptControls({
  server,
  onUninstalled,
}: {
  server: MarketServer
  onUninstalled: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [dialog, setDialog] = useState<'keys' | 'agents' | 'uninstall' | null>(null)
  const inputs = specInputs(server.spec)
  const fromPlugin = isPluginItem(server.id)
  const pluginOff = usePluginItemOff(server.id)
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }
  return (
    <>
      <span className="k-mkt-head__on">
        <Icon icon={Tick02Icon} size={14} />
        {t('listing.installed')}
      </span>
      {fromPlugin && <FromPlugin itemId={server.id} />}
      <SettingSwitch
        label={t('listing.switch', { name: server.title })}
        checked={server.on}
        disabled={pluginOff}
        onChange={(on) => void setServerOn(scope, server.id, on)}
      />
      <Dropdown
        align="end"
        items={[
          ...(inputs.length > 0
            ? [
                {
                  label: t('listing.changeKeys'),
                  icon: Key01Icon,
                  onSelect: () => setDialog('keys'),
                },
              ]
            : []),
          {
            label: t('listing.chooseAgents'),
            icon: UserMultiple02Icon,
            onSelect: () => setDialog('agents'),
          },
          // What came with a plugin leaves with it, so there is nothing to uninstall alone.
          ...(fromPlugin
            ? []
            : [
                {
                  label: t('listing.uninstall'),
                  icon: Delete02Icon,
                  danger: true,
                  divider: true,
                  onSelect: () => setDialog('uninstall'),
                },
              ]),
        ]}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="k-mkt-icon-btn"
            aria-label={t('listing.more', { name: server.title })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </button>
        )}
      />
      <KeysDialog server={server} open={dialog === 'keys'} onOpenChange={close} />
      <AgentsDialog server={server} open={dialog === 'agents'} onOpenChange={close} />
      <UninstallDialog
        server={server}
        open={dialog === 'uninstall'}
        onOpenChange={close}
        onUninstalled={onUninstalled}
      />
    </>
  )
}

/** What the server runs or connects to, how it signs in, and each value it is given or asks for. */
export function Runs({
  spec,
  serverId,
  service,
}: {
  spec: McpSpec
  serverId: string | null
  service: string
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const connection = useMarketplaceStore((s) =>
    serverId ? (s.connections?.[serverId] ?? null) : null,
  )
  const connectionText = useConnectionText()
  const oauth = oauthFlow(spec)
  const keys = useMarketplaceStore((s) => (serverId ? (s.keys?.[serverId] ?? null) : null))
  const keysKnown = useMarketplaceStore((s) => s.keys !== null)
  const values = spec.type === 'http' ? spec.headers : spec.env
  const state = (name: string, required: boolean) => {
    if (!serverId) return t('listing.input.asked')
    if (!keysKnown) return null
    if (keys?.includes(name)) return t('listing.input.set')
    return required ? t('listing.input.notSetRequired') : t('listing.input.notSet')
  }
  return (
    <section>
      <h3>{t('listing.runs')}</h3>
      <div className="k-mkt-list">
        <div className="k-mkt-item">
          <Icon icon={spec.type === 'http' ? LinkSquare02Icon : CommandLineIcon} size={15} />
          <span>
            <b>
              {spec.type === 'http'
                ? t('listing.connectsTo', { transport: t(`listing.transport.${spec.transport}`) })
                : t('listing.runsHere')}
            </b>
            <small className="k-mkt-mono" data-selectable="">
              {spec.type === 'http' ? spec.url : [spec.command, ...spec.args].join(' ')}
            </small>
          </span>
        </div>
        {oauth && (
          <div className="k-mkt-item">
            <Icon icon={Shield01Icon} size={15} />
            <span>
              <b>
                {oauth === 'device'
                  ? t('listing.signsInDevice', { service })
                  : t('listing.signsIn', { service })}
              </b>
              <small>
                {[connectionText(connection), t('listing.signsInNote')].filter(Boolean).join(' · ')}
              </small>
            </span>
          </div>
        )}
        {values.map((value) => (
          <div key={value.name} className="k-mkt-item">
            <Icon
              icon={'input' in value && value.secret ? Key01Icon : SlidersHorizontalIcon}
              size={15}
            />
            <span>
              <b className="k-mkt-mono">{value.name}</b>
              {'input' in value ? (
                <small>
                  {[
                    state(value.name, value.required),
                    value.secret ? t('listing.input.secret') : null,
                    value.prefix?.trim()
                      ? t('listing.input.prefix', { prefix: value.prefix.trim() })
                      : null,
                    value.description || null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              ) : (
                <small className="k-mkt-mono" data-selectable="">
                  {value.value}
                </small>
              )}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

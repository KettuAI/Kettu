// An installed plugin's page in the Marketplace. Its settings are here and nowhere else, since a
// plugin has one home: this page, which its listing turns into once it is installed.

import { useEffect, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  CommandLineIcon,
  FlashIcon,
  SquareLock02Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { authorLinks } from '@shared/listing-links'
import type { MarketListing } from '@shared/market-publish'
import { cleanItemCopy } from '@shared/marketplace-item'
import { TOOL_STOP_AGENTS } from '@shared/plugin-controls'
import {
  declaredSettings,
  missingSettings,
  pluginItemId,
  pluginState,
  pluginViewRevision,
  type InstalledKettuPlugin,
  type PluginState,
  type PluginTemplateSummary,
} from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { PluginView } from '@renderer/features/plugin-views/plugin-view'
import { runPluginAction } from '@renderer/features/plugin-views/run-action'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { FlashContext } from '@renderer/features/settings/model'
import { PlaceAction } from '@renderer/features/settings/places'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadCards, setCardEnabled, useCards } from '@renderer/stores/market-cards'
import { openMarketplace, setMarketplaceTab, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway, useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { useGiveFeedback } from './use-feedback'
import { useAgentName, useBusy } from './hooks'
import { ItemBones, ItemFrame, ItemGone, type ItemBack } from './item-frame'
import { listingExamples } from './item-page-facts'
import type { TalkAbout } from './item-social'
import { listingAbout } from './use-listed-item'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { AskShelf } from './market-item-parts'
import { installsFact, linkFact, sourceFact, updatedFact, versionFact } from './market-facts'
import { PluginPicture, PluginReadme } from './market-listing-plugin'
import { usePluginComputers } from './plugin-computers'
import { runsFact } from './plugin-facts'
import { MarketButton, MarketStatus, Shelf, type MarketFact } from './market-ui'
import { homeShort, itemKey, keptItemKey } from './model'
import { pluginBusy, setPluginOn } from './plugin-actions'
import { PluginActivitySection } from './plugin-activity'
import { AllowanceSection } from './plugin-allowances'
import { PluginBackgroundSection } from './plugin-background'
import { installedCan } from './plugin-can'
import { PluginControlsSection } from './plugin-controls'
import { PluginDiagnosticsSection } from './plugin-diagnostics'
import { usePluginLogs, type PluginLogsHandle } from './plugin-logs'
import { useInstalledPlugins, usePluginPublisher } from './plugin-hooks'
import { takePluginLanding, usePluginLanding, type PluginLanding } from './plugin-landing'
import { CanLines, Line, LinesShelf } from './plugin-lines'
import { PluginListenersSection } from './plugin-listeners'
import { usePluginMenu } from './plugin-menu'
import {
  addedRows,
  contentsRows,
  mergeTemplateRows,
  missingWords,
  programDown,
  scriptPermissions,
  settingRow,
} from './plugin-model'
import { PluginNeedsSection } from './plugin-needs'
import { listedNewer, oneMissing, showSetting, usePluginNotice } from './plugin-notice'
import { PluginProgramSection } from './plugin-program'
import { usePluginSwitch } from './plugin-recall-hooks'
import { PluginChannelSection, PluginSettingCards } from './plugin-settings'
import { PluginItemsSection } from './plugin-ui'
import { PluginWhereSection } from './plugin-where'
import { tryInNewSession } from './ready'
import { useSourceListing } from './share-hooks'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useBackLabel } from './use-item-back'
import { useInstalledText } from './use-item-text'
import { useWorkflows } from './workflow-actions'

/** The views the plugin draws on its own page, and its actions as buttons beside them. */
function StatusSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const { contents } = plugin
  if (!plugin.enabled || !contents.script) return null
  const views = contents.views.filter((view) => view.page)
  const actions = contents.actions ?? []
  if (views.length === 0 && actions.length === 0) return null
  return (
    <Shelf title={t('plugin.page.status')}>
      {views.map((view) => (
        <div key={view.id} className="mkt-lines k-plug-view">
          <PluginView
            request={scope.request}
            hostId={scope.hostId}
            pluginId={plugin.id}
            viewId={view.id}
            revision={pluginViewRevision(plugin)}
            fit
          />
        </div>
      ))}
      {actions.length > 0 && (
        <div className="k-plug-actions">
          {actions.map((action) => {
            const label = languageText(action.title, locale) || action.id
            return (
              <MarketButton
                key={action.id}
                onClick={() =>
                  void runPluginAction({
                    hostId: scope.hostId,
                    pluginId: plugin.id,
                    actionId: action.id,
                    label,
                  })
                }
              >
                <Icon icon={FlashIcon} size={14} />
                {label}
              </MarketButton>
            )
          })}
        </div>
      )}
    </Shelf>
  )
}

/** Everything an installed plugin's page has under its picture, in the order the page reads. */
function PluginParts({
  plugin,
  listing,
  state,
  logs,
  focus,
  flash,
  computers,
}: {
  plugin: InstalledKettuPlugin
  listing: MarketListing | null
  state: PluginState
  logs: PluginLogsHandle
  /** The setting to put the caret in, the first missing one on landing. */
  focus: string | null
  flash: string | null
  computers: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const { entries: workflows } = useWorkflows()
  const [loadedTemplates, setLoadedTemplates] = useState<{
    key: string
    items: PluginTemplateSummary[]
  } | null>(null)
  const [pendingCardRefs, setPendingCardRefs] = useState<ReadonlySet<string>>(() => new Set())
  const { contents } = plugin
  const hasCards = Boolean(contents.cards?.length)
  const hostCards = useCards(scope.hostId)
  useEffect(() => {
    if (hasCards && !offline) void loadCards(scope.hostId)
  }, [hasCards, offline, scope.hostId])
  const templateKey =
    plugin.enabled && contents.templates.length > 0
      ? `${scope.hostId ?? 'local'}:${plugin.id}:${plugin.updatedAt}`
      : null
  useEffect(() => {
    if (!templateKey) return
    let live = true
    scope
      .request('plugins.templates', undefined)
      .then((res) => {
        if (!live) return
        setLoadedTemplates({
          key: templateKey,
          items: res.templates.filter((tpl) => tpl.pluginId === plugin.id),
        })
      })
      .catch(() => {
        if (live) setLoadedTemplates({ key: templateKey, items: [] })
      })
    return () => {
      live = false
    }
  }, [scope, plugin.id, templateKey])
  const liveTemplates =
    templateKey && loadedTemplates?.key === templateKey ? loadedTemplates.items : []
  const missing = missingSettings(plugin)
  const attention = plugin.enabled && missing.length > 0
  const declared = declaredSettings(contents)
  // The one value it still needs is asked for at the top of the page.
  const askedAbove = plugin.enabled && oneMissing(plugin) !== null
  const resolveOpenItem = (row: ReturnType<typeof contentsRows>[number]): (() => void) | null => {
    if (row.kind === 'skill' && row.name) {
      const id = pluginItemId(plugin.id, row.name)
      return () => openMarketplace({ item: keptItemKey('skill', id), tab: 'installed' })
    }
    if (row.kind === 'server' && row.name) {
      const id = pluginItemId(plugin.id, row.name)
      return () => openMarketplace({ item: keptItemKey('mcp', id), tab: 'installed' })
    }
    if (row.kind === 'workflow' && row.name) {
      const found = workflows.find(
        (entry) =>
          entry.origin?.kind === 'plugin' &&
          entry.origin.pluginId === plugin.id &&
          (entry.name === row.name || entry.id.endsWith(`:${row.name}`) || entry.id === row.name),
      )
      if (found) {
        return () =>
          openMarketplace({ item: itemKey({ kind: 'workflow', id: found.id }), tab: 'installed' })
      }
      return () => setMarketplaceTab('installed', 'workflows')
    }
    if (row.kind === 'theme') {
      return () => setMarketplaceTab('installed', 'themes')
    }
    return null
  }
  const resolveItemEnd = (row: ReturnType<typeof contentsRows>[number]): ReactNode => {
    if (row.kind !== 'card' || !row.name) return null
    const card = hostCards?.find(
      (item) =>
        item.source.kind === 'plugin' && item.source.pluginId === plugin.id && item.id === row.name,
    )
    const pending = card ? pendingCardRefs.has(card.ref) : false
    return (
      <SettingSwitch
        label={t('listing.switch', { name: row.title })}
        checked={plugin.enabled && (card?.enabled ?? false)}
        disabled={!plugin.enabled || !card || offline || pending}
        onChange={(on) => {
          if (!card || pendingCardRefs.has(card.ref)) return
          const { ref } = card
          setPendingCardRefs((prev) => new Set(prev).add(ref))
          void setCardEnabled(scope.hostId, ref, on)
            .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
            .finally(() => {
              setPendingCardRefs((prev) => {
                if (!prev.has(ref)) return prev
                const next = new Set(prev)
                next.delete(ref)
                return next
              })
            })
        }}
      />
    )
  }
  const allItemRows = contentsRows(contents)
  const nonCommandRoleRows = mergeTemplateRows(
    allItemRows.filter((row) => row.kind !== 'command' && row.kind !== 'role'),
    liveTemplates,
  )
  const added = addedRows(plugin.added)
  const manifestCmdRoleRows = [...allItemRows, ...added].filter(
    (row) => row.kind === 'command' || row.kind === 'role',
  )
  const can = installedCan(t, contents, { official: listing?.official })
  const skipped = plugin.skipped ?? []
  return (
    <FlashContext.Provider value={flash}>
      <div className="mkt-set kettu-sd">
        {declared.length > 0 && !(askedAbove && declared.length === 1) && (
          <Shelf title={t('plugin.page.settings')}>
            <PluginSettingCards plugin={plugin} missing={attention ? missing : []} focus={focus} />
          </Shelf>
        )}
        <PluginControlsSection plugin={plugin} />
        {(contents.channels ?? []).map((channel) => (
          <PluginChannelSection key={channel.id} plugin={plugin} channel={channel} />
        ))}
        <StatusSection plugin={plugin} />
        <PluginListenersSection plugin={plugin} />
      </div>
      <PluginBackgroundSection plugin={plugin} />
      <LinesShelf title={t('market.item.canDo')}>
        <CanLines lines={can} />
        <ScriptHooks plugin={plugin} />
      </LinesShelf>
      <PluginWhereSection plugin={plugin} />
      <PluginNeedsSection plugin={plugin} />
      <PluginCommandsAndRolesSection pluginId={plugin.id} fallbackRows={manifestCmdRoleRows} />
      <PluginItemsSection
        rows={nonCommandRoleRows}
        resolveOpen={resolveOpenItem}
        resolveEnd={resolveItemEnd}
      />
      <PluginItemsSection
        heading={t('plugin.item.added')}
        rows={added.filter((row) => row.kind !== 'command')}
        resolveOpen={resolveOpenItem}
      />
      {skipped.map((skill) => (
        <p key={skill.name} className="mkt-under" data-selectable="">
          {t('plugin.row.skippedSkill', { name: skill.name, from: skill.from })}
        </p>
      ))}
      <AllowanceSection allows={contents.allows} />
      <PluginProgramSection plugin={plugin} />
      {computers}
      <PluginReadme listing={listing} />
      <PluginActivitySection plugin={plugin} />
      <PluginDiagnosticsSection plugin={plugin} state={state} logsHandle={logs} />
      {contents.warnings.length > 0 && (
        <p className="mkt-under" data-selectable="">
          {t('plugin.note.warnings', { list: contents.warnings.slice(0, 3).join('; ') })}
        </p>
      )}
    </FlashContext.Provider>
  )
}

/** That its script may stop an agent's tool, and hooks Kettu does not run. */
function ScriptHooks({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  const { contents } = plugin
  return (
    <>
      {contents.script && contents.events.includes('session.beforeTool') && (
        <Line
          icon={SquareLock02Icon}
          title={t('plugin.script.stopsTools', {
            agents: new Intl.ListFormat(currentLocale(), { type: 'conjunction' })
              .formatToParts(TOOL_STOP_AGENTS.map(agentName))
              // Chinese sets a space between its own words and Latin names.
              .map(({ value }) => value.replace(/^\p{Script=Han}+$/u, ' $& '))
              .join(''),
          })}
          note={t('plugin.script.stopsToolsNote')}
        />
      )}
      {contents.hooks && (
        <Line
          icon={Alert02Icon}
          title={t('plugin.note.hooksTitle')}
          note={t('plugin.note.hooks')}
        />
      )}
    </>
  )
}

/** Commands & Roles provided by this plugin (D4: displayed inline on the plugin's page). */
function PluginCommandsAndRolesSection({
  pluginId,
  fallbackRows,
}: {
  pluginId: string
  fallbackRows: ReturnType<typeof contentsRows>
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const data = useMarketplaceStore((s) => s.commandsAndRoles)
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!store.commandsAndRoles && !store.commandsAndRolesLoading) {
      store.visitAuxiliary({ installed: true })
    }
  }, [useMarketplaceStore])

  const commands = (data?.commands ?? []).filter(
    (item) => item.origin === 'plugin' && item.pluginId === pluginId,
  )
  const roles = (data?.roles ?? []).filter(
    (item) => item.origin === 'plugin' && item.pluginId === pluginId,
  )
  const scannedCount = commands.length + roles.length
  const totalCount = scannedCount > 0 ? scannedCount : fallbackRows.length
  if (totalCount === 0) return null

  const line = (
    key: string,
    command: boolean,
    title: ReactNode,
    note: ReactNode,
    file?: string,
  ) => (
    <Line
      key={key}
      icon={command ? CommandLineIcon : UserMultiple02Icon}
      title={title}
      note={note}
      end={!isWeb && file && <PlaceAction path={file} icon />}
    />
  )
  return (
    <LinesShelf title={t('v2.installedTabs.commands')}>
      {scannedCount > 0 ? (
        <>
          {commands.map((cmd) =>
            line(
              `cmd:${cmd.name}`,
              true,
              <>
                <code>/{cmd.name}</code>
                {cmd.inputHint && <i className="mkt-tag">{cmd.inputHint}</i>}
              </>,
              cmd.description || homeShort(cmd.file),
              cmd.file,
            ),
          )}
          {roles.map((role) =>
            line(
              `role:${role.name}`,
              false,
              <>
                {role.title}
                <i className="mkt-tag">{role.name}</i>
              </>,
              role.description || homeShort(role.file),
              role.file,
            ),
          )}
        </>
      ) : (
        fallbackRows.map((row, index) =>
          line(
            `${row.kind}:${row.title}:${index}`,
            row.kind === 'command',
            row.kind === 'command' ? <code>/{row.title.replace(/^\//, '')}</code> : row.title,
            row.line,
          ),
        )
      )}
    </LinesShelf>
  )
}

/** What the page does once a way onto it asked: the row it shows and the setting it focuses. */
interface Taken {
  row: string | null
  /** Whether the row flashes, as a search result's does. */
  flash: boolean
  focus: string | null
}

/**
 * Takes, once, what the way onto the page asked of it: the row to show, which flashes as a search
 * result does, and the first missing setting to focus.
 */
function useLanding(
  plugin: InstalledKettuPlugin | null,
  hostId: string | null,
): {
  focus: string | null
  flash: string | null
} {
  const pluginId = plugin?.id ?? null
  const landing = usePluginLanding(pluginId, hostId)
  const [from, setFrom] = useState<PluginLanding | null>(null)
  const [taken, setTaken] = useState<Taken | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  // A new way onto the page is read as the page renders with it.
  if (landing && plugin && landing !== from) {
    setFrom(landing)
    const missing = plugin.enabled ? missingSettings(plugin) : []
    const first = landing.setup ? missing[0] : undefined
    setTaken({
      row: landing.row ?? (first ? settingRow(first.key) : null),
      flash: !!landing.row,
      focus: first?.key ?? null,
    })
  }
  useEffect(() => {
    if (!taken || pluginId === null) return
    takePluginLanding(pluginId, hostId)
    const row = taken.row
    if (!row) return
    // After the page's own scroll to the top, which a new item starts with.
    const frame = requestAnimationFrame(() => {
      document
        .querySelector(`[data-setting-row="${CSS.escape(row)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (taken.flash) setFlash(row)
    })
    const timer = setTimeout(() => setFlash(null), 1600)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [taken, pluginId, hostId])
  return { focus: taken?.focus ?? null, flash }
}

/** An installed plugin's page, from Installed, its listing or anywhere that opens it. */
export function PluginHome({
  id,
  tab,
  back,
  backLabel,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
  backLabel?: string
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const plugins = useInstalledPlugins()
  const error = useMarketplaceStore((s) => s.pluginsError)
  const away = useBackLabel(tab)
  const plugin = plugins?.find((item) => item.id === id) ?? null
  const way = { label: backLabel ?? away, onBack: back }
  if (plugin) return <PluginPage key={plugin.id} plugin={plugin} tab={tab} back={way} />
  return (
    <ItemFrame back={way}>
      {plugins === null && !error ? (
        <ItemBones />
      ) : (
        <ItemGone title={t('market.item.goneTitle')} line={t('market.item.goneLine')} />
      )}
    </ItemFrame>
  )
}

function PluginPage({
  plugin,
  tab,
  back,
}: {
  plugin: InstalledKettuPlugin
  tab: MarketplaceTab
  back: ItemBack
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const publisher = usePluginPublisher()
  const texts = useInstalledText()
  const logs = usePluginLogs(plugin)
  const { focus, flash } = useLanding(plugin, hostId)
  const busy = useBusy(pluginBusy(plugin.id))
  const offline = useHostAway(hostId) !== null
  const listingId = plugin.source.kind === 'kettu' ? plugin.source.id : null
  const listing = useSourceListing(listingId)
  const computers = usePluginComputers(listing, tab)
  const { setOn, dialog: recallDialog } = usePluginSwitch(plugin)
  const { contents } = plugin
  const text = texts.plugin(plugin)
  const name = text.name
  const line = cleanItemCopy(text.description)
  const state = pluginState(plugin)
  const subject = kettuPluginSubject({ name: contents.name, icon: contents.icon })
  const links = authorLinks(contents)
  const local = plugin.source.kind === 'local'
  const own = {
    name,
    kind: 'plugin' as const,
    tile: <ItemTile subject={subject} />,
    installed: true,
    version: contents.version,
  }
  const about: TalkAbout = listing
    ? listingAbout(listing, own)
    : {
        ...own,
        listing: null,
        maker: { name: publisher(plugin), page: null, shape: 'person' },
        mine: local,
        repository:
          links.repository ?? (plugin.source.kind === 'github' ? plugin.source.url : null),
        website: links.homepage,
      }
  const feedback = useGiveFeedback(about)
  const menu = usePluginMenu(plugin, listing, back.onBack, about)
  const notice = usePluginNotice({
    plugin,
    listing,
    logs,
    onFeedback: about.listing || about.repository ? feedback.open : null,
    onRemoved: back.onBack,
  })
  const newer = plugin.availableUpdate !== undefined || listedNewer(plugin, listing) !== null
  const missing = missingSettings(plugin)
  const action =
    state === 'recalled' ? null : busy && newer ? (
      <ItemButton deed="new" busy onClick={() => {}}>
        {t('market.is.updating')}
      </ItemButton>
    ) : state === 'error' ? (
      <ItemButton
        deed="warn"
        busy={busy}
        disabled={offline}
        onClick={() =>
          void setPluginOn(scope, plugin, true).then((next) => {
            if (next && pluginState(next) !== 'error') {
              toast(t('market.item.runningAgain', { name }), undefined, { tone: 'success' })
            }
          })
        }
      >
        {t('market.do.restart')}
      </ItemButton>
    ) : !plugin.enabled ? (
      <ItemButton deed="own" busy={busy} disabled={offline} onClick={() => setOn(true)}>
        {t('market.do.turnOn')}
      </ItemButton>
    ) : missing.length === 0 ? (
      <ItemButton deed="own" onClick={() => tryInNewSession(hostId)}>
        {t('market.do.tryNew')}
      </ItemButton>
    ) : oneMissing(plugin) ? null : (
      <ItemButton deed="warn" onClick={() => showSetting(missing[0]!)}>
        {t('market.do.setUp')}
      </ItemButton>
    )
  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'plugin', id: plugin.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={name}
        kindLabel={[
          t('market.one.plugin'),
          plugin.development ? t('plugin.install.dev') : null,
          namesHosts ? hostName(hostId) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        line={line}
        about={about}
        action={action}
        menu={<MoreMenu name={name} actions={menu.actions} />}
        state={<PluginStatus plugin={plugin} state={state} />}
        toggle={
          <SettingSwitch
            label={t('listing.switch', { name })}
            checked={plugin.enabled}
            disabled={busy || offline}
            onChange={setOn}
          />
        }
        facts={[
          installsFact(t, listing?.visibility === 'private' ? null : listing?.installs),
          runsFact(t, contents.script !== null, scriptPermissions(contents), !!contents.programs),
          versionFact(t, contents.version),
          updatedFact(t, listing?.updatedAt ?? plugin.updatedAt),
          cameFrom(t, plugin, links),
        ]}
        notice={notice}
        part={{
          kind: 'plugin',
          kindName: t('market.one.plugin'),
          name,
          publisher: publisher(plugin),
          description: line,
          version: contents.version,
          host: namesHosts ? hostName(hostId) : null,
          tag: plugin.development ? t('plugin.install.dev') : null,
          on: plugin.enabled,
          parts: { icon: <ItemTile subject={subject} size="big" /> },
        }}
      >
        <PluginPicture listing={listing} channels={contents.botChannels?.length ?? 0} />
        {listing && <AskShelf prompts={listingExamples(listing, currentLocale())} installed />}
        <PluginParts
          plugin={plugin}
          listing={listing}
          state={state}
          logs={logs}
          focus={focus}
          flash={flash}
          computers={computers}
        />
      </ItemPage>
      {menu.dialogs}
      {recallDialog}
      {feedback.dialog}
    </>
  )
}

/** How it is doing: what its script says of itself, or what stands in its way. */
function PluginStatus({ plugin, state }: { plugin: InstalledKettuPlugin; state: PluginState }) {
  const { t } = useTranslation('marketplace')
  if (state === 'recalled') {
    return <MarketStatus tone="warn">{t('plugin.state.recalled')}</MarketStatus>
  }
  if (state === 'off') return <MarketStatus tone="off">{t('market.is.off')}</MarketStatus>
  if (state === 'error') return <MarketStatus tone="warn">{t('market.is.stopped')}</MarketStatus>
  if (programDown(plugin)) {
    return <MarketStatus tone="warn">{t('plugin.state.program')}</MarketStatus>
  }
  if (state === 'needsSetup') {
    return (
      <MarketStatus tone="warn">
        {t('market.is.missing', { what: missingWords(missingSettings(plugin)) })}
      </MarketStatus>
    )
  }
  if (plugin.held) {
    return (
      <MarketStatus tone="warn">
        {plugin.held.version
          ? t('market.is.needsPermission', { version: plugin.held.version })
          : t('market.is.newPermission')}
      </MarketStatus>
    )
  }
  if (plugin.availableUpdate) {
    return (
      <MarketStatus tone="new">
        {t('market.is.updateReady', { version: plugin.availableUpdate.version })}
      </MarketStatus>
    )
  }
  return <MarketStatus tone="ok">{plugin.status ?? t('market.is.on')}</MarketStatus>
}

/** Where it came from: its folder, its repository, or the website its maker filled in. */
function cameFrom(
  t: TFunction<'marketplace'>,
  { source }: InstalledKettuPlugin,
  links: ReturnType<typeof authorLinks>,
): MarketFact | null {
  if (source.kind === 'local') {
    return { label: t('market.facts.source'), value: homeShort(source.path) }
  }
  return source.kind === 'github' ? sourceFact(t, source.url) : linkFact(t, links)
}

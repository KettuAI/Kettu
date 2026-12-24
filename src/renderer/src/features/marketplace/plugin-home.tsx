// A plugin's one home: its page in the Marketplace, which its listing turns into once it is
// installed. One page from top to bottom: the state Kettu judges and the line its script sets,
// its settings, the notices it is sent, its own views and actions, where else it shows up, what
// its script may do and what it did, and Uninstall.

import { useInstalledText } from './use-item-text'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  AiBrain01Icon,
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  AtIcon,
  CloudUploadIcon,
  CommandLineIcon,
  Copy01Icon,
  DashboardSpeed02Icon,
  Download01Icon,
  FlashIcon,
  InformationCircleIcon,
  Link01Icon,
  Message01Icon,
  Search01Icon,
  SidebarRightIcon,
  SquareLock02Icon,
  Tick02Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { sortedBotsForHost } from '@shared/bot-sidebar-dedupe'
import { TOOL_STOP_AGENTS } from '@shared/plugin-controls'
import { parseLinkPattern } from '@shared/plugin-refs'
import { slotOffered, slotSpec } from '@shared/plugin-slots'
import {
  declaredSettings,
  missingSettings,
  PLUGIN_LOG_BUFFER_LIMIT,
  pluginItemId,
  pluginState,
  pluginViewRevision,
  type InstalledKettuPlugin,
  type PluginLogEntry,
  type PluginSkippedUpdate,
  type PluginState,
  type PluginTemplateSummary,
} from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { PluginView } from '@renderer/features/plugin-views/plugin-view'
import { runPluginAction } from '@renderer/features/plugin-views/run-action'
import { setEntryShown, useEntryShown } from '@renderer/features/slots/choices'
import { slotIcon } from '@renderer/features/slots/plugin-icon'
import { openPluginMain } from '@renderer/stores/plugin-page'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { DangerButton, Pill, SettingSwitch } from '@renderer/features/settings/controls'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { formatMemoryLayerNames } from '@renderer/features/settings/memory-providers'
import { FlashContext } from '@renderer/features/settings/model'
import { PlaceAction } from '@renderer/features/settings/places'
import { focusedPane } from '@renderer/features/split/layout'
import { copyOrTell } from '@renderer/lib/clipboard'
import { hostOfPath } from '@renderer/lib/host-paths'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { isMac, isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { setUsageView } from '@renderer/stores/usage'
import {
  openBotEditor,
  openBotManage,
  openMarketplace,
  openPluginPane,
  openSession,
  openSettingsRow,
  openUsage,
  setMarketplaceTab,
  useViewStore,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { cleanItemCopy } from '@shared/marketplace-item'
import { PluginToolAgentsDialog } from './dialogs'
import { useAgentName, useBusy } from './hooks'
import { glideListRows } from './list-glide'
import { homeShort, itemKey, keptItemKey } from './model'
import { PluginActivitySection } from './plugin-activity'
import {
  applyAvailablePluginUpdate,
  pluginBusy,
  restoreSkippedUpdate,
  setPluginOn,
} from './plugin-actions'
import { AllowanceSection } from './plugin-allowances'
import { PluginBackgroundSection } from './plugin-background'
import { useInstalledPlugins, usePluginPublisher } from './plugin-hooks'
import { Line, PermissionLine, PluginUpdateDialog } from './plugin-install'
import { PluginListenersSection } from './plugin-listeners'
import { takePluginLanding, usePluginLanding, type PluginLanding } from './plugin-landing'
import {
  addedRows,
  contentsRows,
  heldWords,
  mergeTemplateRows,
  missingWords,
  permissionRows,
  pluginTitle,
  SCRIPT_ICON,
  scriptPermissions,
  settingRow,
} from './plugin-model'
import { PluginControlsSection } from './plugin-controls'
import { PluginNeedsSection } from './plugin-needs'
import { PluginProgramBanner, PluginProgramSection } from './plugin-program'
import { PluginRecallPanel } from './plugin-recall-panel'
import { PluginChannelSection, PluginSettingCards } from './plugin-settings'
import {
  PluginControls,
  PluginInstalledSide,
  PluginItemsSection,
  PluginUninstallDialog,
} from './plugin-ui'
import { backLabelForTab } from './item-page-model'
import { InstalledItemPart } from './item-parts'
import { ListingFrame, ListingSkeleton, Missing } from './parts'
import { KindTag } from './rows'
import { ListedPluginUpdate } from './listed-plugin-update'
import { SourceCopyLink } from './share-link'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useWorkflows } from './workflow-actions'

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

const WHERE_ICON = {
  pane: SidebarRightIcon,
  mention: AtIcon,
  link: Link01Icon,
  action: Search01Icon,
  tools: AiBrain01Icon,
  bots: Message01Icon,
  sync: CloudUploadIcon,
  quota: DashboardSpeed02Icon,
} as const satisfies Record<string, IconSvgElement>

/** One place the plugin shows up: where, what it adds there, and a way to it. */
function WhereRow({
  icon,
  place,
  title,
  note,
  end,
}: {
  icon: IconSvgElement
  place: string
  title: string
  note?: string | null
  end?: ReactNode
}) {
  return (
    <div className="k-plug-where">
      <Icon icon={icon} size={15} />
      <span className="k-plug-where__place">{place}</span>
      <span className="k-plug-where__text">
        <b>{title}</b>
        {note && <small>{note}</small>}
      </span>
      {end && <span className="k-plug-where__end">{end}</span>}
    </div>
  )
}

/** The session the window last showed, when it runs on the plugin's host. */
function useLastSession(hostId: string | null): { sessionId: string; projectPath: string } | null {
  const view = useViewStore((s) => focusedPane(s.layout).view)
  if (view.kind !== 'session' || view.projectPath === null) return null
  return hostOfPath(view.projectPath) === hostId
    ? { sessionId: view.sessionId, projectPath: view.projectPath }
    : null
}

/** Side panel, @ menu, replies, Search and agents: each place the plugin adds something. */
function WhereSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const last = useLastSession(scope.hostId)
  const [choosing, setChoosing] = useState(false)
  const shown = useEntryShown()
  const locale = currentLocale()
  const { contents } = plugin
  if (
    !contents.script &&
    !contents.memoryBackend &&
    !contents.syncBackend &&
    !contents.quotaSource
  ) {
    return null
  }
  const rows: ReactNode[] = []
  for (const pane of contents.views.filter((view) => view.pane)) {
    rows.push(
      <WhereRow
        key={`pane:${pane.id}`}
        icon={WHERE_ICON.pane}
        place={t('plugin.where.sidePanel')}
        title={languageText(pane.title, locale) || pane.id}
        note={pane.description ? languageText(pane.description, locale) : null}
        end={
          last &&
          plugin.enabled && (
            <button
              type="button"
              className="k-plug-go"
              onClick={() => {
                openSession(last.sessionId, last.projectPath)
                openPluginPane(last.sessionId, { pluginId: plugin.id, viewId: pane.id })
              }}
            >
              {t('plugin.where.openInSession')}
            </button>
          )
        }
      />,
    )
  }
  const slots = contents.slots ?? []
  for (const slot of slots) {
    const view = contents.views.find((item) => item.id === slot.view)
    const title = languageText(slot.title, locale)
    const entry = { decl: slot, plugin: { pluginId: plugin.id }, offered: slotOffered(slot, slots) }
    // A computer's own notifications are set on it; the menu bar's panel and the island are only in
    // the desktop app on a Mac.
    const notice = slot.slot === 'notice.kind'
    const here =
      !slotSpec(slot.slot).desktop || (!isWeb && (notice ? scope.hostId === null : isMac))
    rows.push(
      <WhereRow
        key={`slot:${slot.id}`}
        icon={slotIcon(slot, view?.icon)}
        place={t(`plugin.where.slot.${slot.slot}`)}
        title={title}
        note={slot.description ? languageText(slot.description, locale) : null}
        end={
          plugin.enabled &&
          (here ? (
            <>
              {view && slot.slot === 'sidebar.page' && (
                <button
                  type="button"
                  className="k-plug-go"
                  onClick={() =>
                    openPluginMain({ hostId: scope.hostId, pluginId: plugin.id, viewId: view.id })
                  }
                >
                  {t('plugin.where.openPage')}
                </button>
              )}
              <SettingSwitch
                label={t('plugin.where.switch', { title })}
                checked={shown(entry)}
                onChange={(on) => setEntryShown(entry, on)}
              />
            </>
          ) : (
            <span className="k-plug-where__place">
              {t(notice ? 'plugin.where.itsComputer' : 'plugin.where.macOnly')}
            </span>
          ))
        }
      />,
    )
  }
  for (const mention of contents.mentions) {
    rows.push(
      <WhereRow
        key={`mention:${mention.id}`}
        icon={WHERE_ICON.mention}
        place={t('plugin.where.mentions')}
        title={languageText(mention.title, locale) || mention.id}
        note={t('plugin.where.mentionNote')}
      />,
    )
  }
  const hosts = [
    ...new Set(
      contents.links.flatMap((link) =>
        link.patterns.flatMap((text) => parseLinkPattern(text)?.host ?? []),
      ),
    ),
  ]
  if (hosts.length > 0) {
    rows.push(
      <WhereRow
        key="links"
        icon={WHERE_ICON.link}
        place={t('plugin.where.replies')}
        title={t('plugin.where.links')}
        note={t('plugin.where.linksNote', { hosts: hosts.join(', ') })}
      />,
    )
  }
  for (const action of contents.actions ?? []) {
    rows.push(
      <WhereRow
        key={`action:${action.id}`}
        icon={WHERE_ICON.action}
        place={t('plugin.where.search')}
        title={languageText(action.title, locale) || action.id}
        note={action.description ? languageText(action.description, locale) : null}
      />,
    )
  }
  const openBotsEntries = () => {
    const { byId, homes } = useBotsStore.getState()
    const target = sortedBotsForHost({ byId, homes, hostId: scope.hostId })[0] ?? null
    if (target) openBotManage(target.id, 'triggers')
    else openBotEditor(null, { hostId: scope.hostId })
  }
  for (const botChannel of contents.botChannels ?? []) {
    rows.push(
      <WhereRow
        key={`botChannel:${botChannel.id}`}
        icon={WHERE_ICON.bots}
        place={t('plugin.where.bots')}
        title={languageText(botChannel.title, locale) || botChannel.id}
        note={
          botChannel.description
            ? languageText(botChannel.description, locale)
            : t('plugin.where.botChannelNote')
        }
        end={
          plugin.enabled && (
            <button type="button" className="k-plug-go" onClick={openBotsEntries}>
              {t('plugin.where.openBots')}
            </button>
          )
        }
      />,
    )
  }
  if (contents.syncBackend) {
    const sb = contents.syncBackend
    const sbTitle = languageText(sb.title, locale) || sb.id
    const sbDesc = sb.description ? languageText(sb.description, locale) : null
    rows.push(
      <WhereRow
        key="syncBackend"
        icon={WHERE_ICON.sync}
        place={t('plugin.where.sync')}
        title={t('plugin.where.syncProvider')}
        note={sbDesc ? `${sbTitle} · ${sbDesc}` : sbTitle}
        end={
          !isWeb && (
            <button
              type="button"
              className="k-plug-go"
              onClick={() => openSettingsRow('sync', null, 'backend')}
            >
              {t('plugin.where.openSync')}
            </button>
          )
        }
      />,
    )
  }
  if (contents.quotaSource) {
    const qs = contents.quotaSource
    const qsTitle = languageText(qs.title, locale) || qs.id
    const qsDesc = qs.description ? languageText(qs.description, locale) : null
    rows.push(
      <WhereRow
        key="quotaSource"
        icon={WHERE_ICON.quota}
        place={t('plugin.where.quota')}
        title={t('plugin.where.quotaSource')}
        note={qsDesc ? `${qsTitle} · ${qsDesc}` : qsTitle}
        end={
          <button
            type="button"
            className="k-plug-go"
            onClick={() => {
              setUsageView('quota')
              openUsage()
            }}
          >
            {t('plugin.where.openQuota')}
          </button>
        }
      />,
    )
  }
  if (contents.memoryBackend) {
    const mb = contents.memoryBackend
    const mbTitle = languageText(mb.title, locale) || mb.id
    const layersText = formatMemoryLayerNames(
      mb.layers,
      (layer) => t(`plugin.memoryLayer.${layer}`),
      locale,
    )
    rows.push(
      <WhereRow
        key="memoryBackend"
        icon={MEMORY_GLYPH}
        place={t('plugin.where.memory')}
        title={t('plugin.where.memoryProvider')}
        note={t('plugin.where.memoryProviderNote', { title: mbTitle, layers: layersText })}
        end={
          <button
            type="button"
            className="k-plug-go"
            onClick={() => openHostSettingsRow(scope.hostId, 'memory', null, 'providers')}
          >
            {t('plugin.where.openMemory')}
          </button>
        }
      />,
    )
  }
  const tools = contents.permissions.includes('tools') ? contents.tools : []
  if (tools.length > 0) {
    const agents = plugin.toolAgents ?? 'all'
    const given =
      agents === 'all'
        ? t('listing.everyAgent')
        : agents.length === 1
          ? agentName(agents[0]!)
          : agents.length === 0
            ? t('plugin.where.noAgent')
            : t('plugin.where.agents', { count: agents.length })
    const title = pluginTitle(contents, locale)
    rows.push(
      <WhereRow
        key="tools"
        icon={WHERE_ICON.tools}
        place={t('plugin.where.agentsPlace')}
        title={t('plugin.where.tools', { count: tools.length })}
        note={tools.map((tool) => tool.name).join(', ')}
        end={
          <>
            <button
              type="button"
              className="k-plug-select"
              aria-label={t('plugin.where.chooseAgents', { name: title })}
              onClick={() => setChoosing(true)}
            >
              {given}
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
            <PluginToolAgentsDialog
              plugin={plugin}
              name={title}
              open={choosing}
              onOpenChange={setChoosing}
            />
          </>
        }
      />,
    )
  }
  if (rows.length === 0) return null
  return (
    <section className="k-plug-sec">
      <h3>
        {t('plugin.page.where')}
        <span className="k-plug-sec__count">{rows.length}</span>
      </h3>
      <div className="ui-sg-card">{rows}</div>
    </section>
  )
}

/** The views the plugin draws on its own page, and its actions as buttons beside them. */
export function StatusSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const { contents } = plugin
  if (!plugin.enabled || !contents.script) return null
  const views = contents.views.filter((view) => view.page)
  const actions = contents.actions ?? []
  if (views.length === 0 && actions.length === 0) return null
  return (
    <section className="k-plug-sec">
      <h3>{t('plugin.page.status')}</h3>
      {views.map((view) => (
        <div key={view.id} className="ui-sg-card k-plug-view">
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
              <Button
                key={action.id}
                size="md"
                variant="secondary"
                icon={<Icon icon={FlashIcon} size={14} />}
                onClick={() =>
                  void runPluginAction({
                    hostId: scope.hostId,
                    pluginId: plugin.id,
                    actionId: action.id,
                    label,
                  })
                }
              >
                {label}
              </Button>
            )
          })}
        </div>
      )}
    </section>
  )
}

type DiagnosticFilter = 'all' | 'warn' | 'error'

function formatLogTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function logLevelTag(level: PluginLogEntry['level']): string {
  switch (level) {
    case 'error':
      return 'ERR'
    case 'warn':
      return 'WARN'
    case 'debug':
      return 'DBG'
    default:
      return 'INFO'
  }
}

/** Picks the most informative recent error line for the crash banner. */
function latestErrorSummary(logs: readonly PluginLogEntry[]): string | null {
  let fallback: string | null = null
  for (let i = logs.length - 1; i >= 0; i--) {
    const entry = logs[i]!
    if (entry.level !== 'error') continue
    if (fallback === null) fallback = entry.text
    if (!/disabled after \d+ crashes/i.test(entry.text)) return entry.text
  }
  return fallback
}

interface PluginLogsHandle {
  logs: PluginLogEntry[]
  limit: number
  loading: boolean
  clearing: boolean
  refresh: () => void
  clear: () => Promise<void>
}

function usePluginLogs(plugin: InstalledKettuPlugin | null): PluginLogsHandle {
  const scope = useHostScope()
  const pluginId = plugin?.contents.script ? plugin.id : null
  const revision = plugin
    ? `${plugin.id}:${plugin.enabled}:${plugin.scriptState ?? ''}:${plugin.updatedAt}`
    : null
  const [tick, setTick] = useState(0)
  const fetchKey = pluginId ? `${pluginId}:${revision ?? ''}:${tick}` : null
  const [state, setState] = useState<{
    key: string
    pluginId: string
    logs: PluginLogEntry[]
    limit: number
  } | null>(null)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    if (!pluginId || !fetchKey) return
    let live = true
    scope
      .request('plugins.logs', { pluginId })
      .then((res) => {
        if (!live) return
        setState({ key: fetchKey, pluginId, logs: res.logs, limit: res.limit })
      })
      .catch(() => {
        if (!live) return
        setState((prev) =>
          prev?.pluginId === pluginId
            ? { ...prev, key: fetchKey }
            : { key: fetchKey, pluginId, logs: [], limit: PLUGIN_LOG_BUFFER_LIMIT },
        )
      })
    return () => {
      live = false
    }
  }, [scope, pluginId, fetchKey])

  const refresh = useCallback(() => setTick((n) => n + 1), [])

  const clear = useCallback(async () => {
    if (!pluginId || !fetchKey || clearing) return
    setClearing(true)
    try {
      await scope.request('plugins.clearLogs', { pluginId })
      setState((prev) => ({
        key: fetchKey,
        pluginId,
        logs: [],
        limit: prev?.pluginId === pluginId ? prev.limit : PLUGIN_LOG_BUFFER_LIMIT,
      }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setClearing(false)
    }
  }, [scope, pluginId, fetchKey, clearing])

  return {
    logs: state?.pluginId === pluginId ? state.logs : [],
    limit: state?.pluginId === pluginId ? state.limit : PLUGIN_LOG_BUFFER_LIMIT,
    loading: Boolean(fetchKey && state?.key !== fetchKey),
    clearing,
    refresh,
    clear,
  }
}

/** Collapsible runtime logs & diagnostics section: quiet single line when healthy, auto-open on crash. */
function PluginDiagnosticsSection({
  plugin,
  state,
  logsHandle,
}: {
  plugin: InstalledKettuPlugin
  state: PluginState
  logsHandle: PluginLogsHandle
}) {
  const { t } = useTranslation('marketplace')
  const crashed = state === 'error'
  const [open, setOpen] = useState(crashed)
  const [filter, setFilter] = useState<DiagnosticFilter>('all')
  const prevPluginId = useRef(plugin.id)
  const prevCrashed = useRef(crashed)

  useEffect(() => {
    if (prevPluginId.current !== plugin.id) {
      prevPluginId.current = plugin.id
      prevCrashed.current = crashed
      setOpen(crashed)
      setFilter('all')
      return
    }
    if (crashed && !prevCrashed.current) {
      setOpen(true)
    }
    prevCrashed.current = crashed
  }, [plugin.id, crashed])

  const { logs, limit, loading, clearing, refresh, clear } = logsHandle
  const errorCount = useMemo(() => logs.filter((entry) => entry.level === 'error').length, [logs])
  const filtered = useMemo(() => {
    if (filter === 'all') return logs
    return logs.filter((entry) => entry.level === filter)
  }, [logs, filter])

  if (!plugin.contents.script) return null

  const toggleOpen = () => {
    const next = !open
    setOpen(next)
    if (next) refresh()
  }

  const copyDiagnostics = async () => {
    const title = pluginTitle(plugin.contents, currentLocale())
    const header = [
      `Plugin: ${title} (${plugin.id})`,
      ...(plugin.contents.version ? [`Version: ${plugin.contents.version}`] : []),
      `State: ${state} (enabled=${plugin.enabled}, scriptState=${plugin.scriptState ?? 'none'})`,
      `Logs (${logs.length}/${limit}):`,
    ]
    const lines = logs.map(
      (entry) => `[${formatLogTime(entry.at)}] ${logLevelTag(entry.level)} ${entry.text}`,
    )
    await copyOrTell([...header, ...lines].join('\n'), () =>
      toast(t('plugin.diagnostics.copied'), undefined, { tone: 'success' }),
    )
  }

  return (
    <section className="k-plug-sec">
      <h3>{t('plugin.diagnostics.heading')}</h3>
      <div className="k-plug-diag">
        <button
          type="button"
          className="k-plug-diag__head"
          aria-expanded={open}
          onClick={toggleOpen}
        >
          <span className="k-plug-diag__title">
            <span className="k-plug-diag__caret">
              <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} />
            </span>
            <span>{t('plugin.diagnostics.recentOutput')}</span>
            <span className="k-plug-diag__tag">
              {t('plugin.diagnostics.entryCount', { count: logs.length })}
            </span>
            {errorCount > 0 && (
              <span className="k-plug-diag__tag" data-tone="danger">
                {t('plugin.diagnostics.errorCount', { count: errorCount })}
              </span>
            )}
          </span>
          <span className="k-plug-diag__hint">{t('plugin.diagnostics.hint', { limit })}</span>
        </button>

        {open && (
          <div className="k-plug-diag__body">
            <div className="k-plug-diag__toolbar">
              <SegmentedControl
                variant="tray"
                size="sm"
                className="ui-segc--row"
                aria-label={t('plugin.diagnostics.filterLabel')}
                value={filter}
                onChange={setFilter}
                options={(['all', 'warn', 'error'] as const).map((level) => ({
                  value: level,
                  label: t(`plugin.diagnostics.filter.${level}`),
                }))}
              />
              <div className="k-plug-diag__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={ArrowReloadHorizontalIcon} size={13} />}
                  aria-label={t('plugin.diagnostics.refresh')}
                  disabled={loading}
                  onClick={refresh}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Icon icon={Copy01Icon} size={13} />}
                  onClick={() => void copyDiagnostics()}
                >
                  {t('plugin.diagnostics.copy')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={clearing || logs.length === 0}
                  onClick={() => void clear()}
                >
                  {t('plugin.diagnostics.clear')}
                </Button>
              </div>
            </div>

            <div className="k-plug-diag__box" role="log" aria-live="polite">
              {filtered.length === 0 ? (
                <p className="k-plug-diag__empty">
                  {loading && logs.length === 0
                    ? t('plugin.diagnostics.loading')
                    : logs.length === 0
                      ? t('plugin.diagnostics.empty')
                      : t('plugin.diagnostics.emptyFilter')}
                </p>
              ) : (
                filtered.map((entry) => (
                  <div key={entry.id} className="k-plug-diag__line">
                    <span className="k-plug-diag__ts">{formatLogTime(entry.at)}</span>
                    <span className="k-plug-diag__lvl" data-level={entry.level}>
                      {logLevelTag(entry.level)}
                    </span>
                    <span className="k-plug-diag__msg" data-selectable="">
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

/** The page's sections under its head, in the order the page reads. */
function PluginBody({
  plugin,
  state,
  logsHandle,
  focus,
  flash,
  onRemoved,
}: {
  plugin: InstalledKettuPlugin
  state: PluginState
  logsHandle: PluginLogsHandle
  /** The setting to put the caret in, the first missing one on landing. */
  focus: string | null
  flash: string | null
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const { entries: workflows } = useWorkflows()
  const [removing, setRemoving] = useState(false)
  const [loadedTemplates, setLoadedTemplates] = useState<{
    key: string
    items: PluginTemplateSummary[]
  } | null>(null)
  const { contents } = plugin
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
  const permissions = permissionRows(scriptPermissions(contents))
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
  const allItemRows = contentsRows(contents)
  const nonCommandRoleRows = mergeTemplateRows(
    allItemRows.filter((row) => row.kind !== 'command' && row.kind !== 'role'),
    liveTemplates,
  )
  const added = addedRows(plugin.added)
  const manifestCmdRoleRows = [...allItemRows, ...added].filter(
    (row) => row.kind === 'command' || row.kind === 'role',
  )
  return (
    <FlashContext.Provider value={flash}>
      <div className="k-mkt-body__main kettu-sd k-plug-home">
        <PluginDiagnosticsSection plugin={plugin} state={state} logsHandle={logsHandle} />
        {declaredSettings(contents).length > 0 && (
          <section className="k-plug-sec">
            <h3>{t('plugin.page.settings')}</h3>
            <PluginSettingCards plugin={plugin} missing={attention ? missing : []} focus={focus} />
            {attention && (
              <p className="k-plug-missing" role="status">
                <Icon icon={Alert02Icon} size={14} />
                {t('plugin.page.missing', { what: missingWords(missing) })}
              </p>
            )}
          </section>
        )}
        <PluginControlsSection plugin={plugin} />
        {(contents.channels ?? []).map((channel) => (
          <PluginChannelSection key={channel.id} plugin={plugin} channel={channel} />
        ))}
        <StatusSection plugin={plugin} />
        <PluginListenersSection plugin={plugin} />
        <PluginBackgroundSection plugin={plugin} />
        <WhereSection plugin={plugin} />
        <PluginNeedsSection plugin={plugin} />
        <PluginCommandsAndRolesSection pluginId={plugin.id} fallbackRows={manifestCmdRoleRows} />
        <PluginItemsSection rows={nonCommandRoleRows} resolveOpen={resolveOpenItem} />
        <PluginItemsSection
          heading={t('plugin.item.added')}
          rows={added.filter((row) => row.kind !== 'command')}
          resolveOpen={resolveOpenItem}
        />
        <AllowanceSection allows={contents.allows} />
        {contents.script && (
          <section className="k-plug-sec">
            <h3>
              {t('plugin.script.heading')}
              <span className="k-plug-sec__count">{permissions.length}</span>
            </h3>
            <div className="k-mkt-list">
              <Line
                icon={SCRIPT_ICON}
                title={t('plugin.script.runs')}
                note={t('plugin.script.runsNote')}
              />
              {permissions.map((row) => (
                <PermissionLine key={row.permission} row={row} />
              ))}
              {contents.events.includes('session.beforeTool') && (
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
            </div>
          </section>
        )}
        <PluginProgramSection plugin={plugin} />
        <PluginActivitySection plugin={plugin} />
        {contents.warnings.length > 0 && (
          <p className="k-mkt-section-note k-plug-devnote" data-selectable="">
            {t('plugin.note.warnings', { list: contents.warnings.slice(0, 3).join('; ') })}
          </p>
        )}
        <div className="k-plug-uninstall">
          <DangerButton onClick={() => setRemoving(true)}>
            {t('plugin.page.uninstall')}
          </DangerButton>
        </div>
        <PluginUninstallDialog
          plugin={plugin}
          open={removing}
          onOpenChange={setRemoving}
          onRemoved={onRemoved}
        />
      </div>
    </FlashContext.Provider>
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

  return (
    <section className="k-plug-sec">
      <h3>
        {t('v2.installedTabs.commands')}
        <span className="k-plug-sec__count">{totalCount}</span>
      </h3>
      <div ref={glideListRows} className="mx-list">
        {scannedCount > 0 ? (
          <>
            {commands.map((cmd) => (
              <div key={`cmd:${cmd.name}`} className="mx-row" data-plain="">
                <span className="mx-icon-tile mx-icon-tile--sm">
                  <Icon icon={CommandLineIcon} size={15} />
                </span>
                <div className="mx-row__text">
                  <b>
                    <code className="mx-mono">/{cmd.name}</code>
                    {cmd.inputHint && <small>{cmd.inputHint}</small>}
                  </b>
                  <small>{cmd.description || homeShort(cmd.file)}</small>
                </div>
                {!isWeb && (
                  <div className="mx-row__end">
                    <PlaceAction path={cmd.file} icon />
                  </div>
                )}
              </div>
            ))}
            {roles.map((role) => (
              <div key={`role:${role.name}`} className="mx-row" data-plain="">
                <span className="mx-icon-tile mx-icon-tile--sm">
                  <Icon icon={UserMultiple02Icon} size={15} />
                </span>
                <div className="mx-row__text">
                  <b>
                    {role.title}
                    <code className="mx-mono">{role.name}</code>
                  </b>
                  <small>{role.description || homeShort(role.file)}</small>
                </div>
                {!isWeb && (
                  <div className="mx-row__end">
                    <PlaceAction path={role.file} icon />
                  </div>
                )}
              </div>
            ))}
          </>
        ) : (
          fallbackRows.map((row, idx) => (
            <div key={`${row.kind}:${row.title}:${idx}`} className="mx-row" data-plain="">
              <span className="mx-icon-tile mx-icon-tile--sm">
                <Icon
                  icon={row.kind === 'command' ? CommandLineIcon : UserMultiple02Icon}
                  size={15}
                />
              </span>
              <div className="mx-row__text">
                <b>{row.kind === 'command' ? `/${row.title.replace(/^\//, '')}` : row.title}</b>
                {row.line && <small>{row.line}</small>}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  )
}

/** The line under the head: what the script says about itself (errors use the crash banner). */
function StatusLine({ plugin, state }: { plugin: InstalledKettuPlugin; state: PluginState }) {
  if (state === 'error' || !plugin.status) return null
  return (
    <p className="k-plug-status" data-selectable="">
      <Icon icon={Tick02Icon} size={14} />
      {plugin.status}
    </p>
  )
}

/** What the page does once a way onto it asked: the row it shows and the setting it focuses. */
interface Taken {
  row: string | null
  /** Whether the row flashes, as a search result's does. */
  flash: boolean
  focus: string | null
  /** What a toast says after an install. */
  toast: string | null
}

/**
 * Takes, once, what the way onto the page asked of it: the row to show, which flashes as a search
 * result does, and the first missing setting to focus, with a toast after an install.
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
    const name = pluginTitle(plugin.contents, currentLocale())
    setTaken({
      row: landing.row ?? (first ? settingRow(first.key) : null),
      flash: !!landing.row,
      focus: first?.key ?? null,
      toast: !landing.installed
        ? null
        : missing.length > 0
          ? tm('plugin.toast.installedSetup', { name, what: missingWords(missing) })
          : tm('plugin.toast.installed', { name }),
    })
  }
  useEffect(() => {
    if (!taken || pluginId === null) return
    takePluginLanding(pluginId, hostId)
    if (taken.toast) toast(taken.toast, undefined, { tone: 'success' })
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

/** An installed plugin's page, from the Installed tab, its listing or anywhere that opens it. */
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
  const scope = useHostScope()
  const { hostId, useMarketplaceStore } = scope
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const plugins = useInstalledPlugins()
  const error = useMarketplaceStore((s) => s.pluginsError)
  const publisher = usePluginPublisher()
  const texts = useInstalledText()
  const [updating, setUpdating] = useState(false)
  const plugin = plugins?.find((item) => item.id === id) ?? null
  const pluginUpdating = useBusy(plugin ? pluginBusy(plugin.id) : '')
  const logsHandle = usePluginLogs(plugin)
  const { focus, flash } = useLanding(plugin, hostId)
  if (!plugin) {
    return (
      <ListingFrame
        back={back}
        label={backLabel ?? backLabelForTab(tab, t)}
        preserveLabel={Boolean(backLabel)}
      >
        {plugins === null && !error ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }
  const { contents } = plugin
  const text = texts.plugin(plugin)
  const title = text.name
  const description = cleanItemCopy(text.description)
  const state = pluginState(plugin)
  const crashSummary = state === 'error' ? latestErrorSummary(logsHandle.logs) : null
  const icon = (
    <ItemTile
      subject={kettuPluginSubject({ name: contents.name, icon: contents.icon })}
      size="big"
    />
  )
  const listingId = plugin.source.kind === 'kettu' ? plugin.source.id : null
  const actions = (
    <PluginControls
      plugin={plugin}
      onRemoved={back}
      share={<SourceCopyLink listingId={listingId} />}
    />
  )
  return (
    <ListingFrame
      back={back}
      label={backLabel ?? backLabelForTab(tab, t)}
      crumb={title}
      preserveLabel={Boolean(backLabel)}
      rise
    >
      <InstalledItemPart
        place="page"
        kind="plugin"
        kindName={t('kind.plugin')}
        name={title}
        publisher={publisher(plugin)}
        description={description}
        version={contents.version}
        host={namesHosts ? hostName(hostId) : null}
        tag={plugin.development ? t('plugin.install.dev') : null}
        on={plugin.enabled}
        parts={{ icon, actions }}
      >
        <header className="k-mkt-head">
          {icon}
          <span className="k-mkt-head__title">
            <span className="k-mkt-head__name">
              <h1>{title}</h1>
              <KindTag kind="plugin" />
              {plugin.development && <Pill>{t('plugin.install.dev')}</Pill>}
            </span>
            <span className="k-mkt-head__pub">
              {publisher(plugin)}
              {contents.version && <span className="k-mkt-head__trust">{contents.version}</span>}
              {namesHosts && (
                <span className="k-mkt-head__trust">
                  {'· '}
                  {hostName(hostId)}
                </span>
              )}
            </span>
            {description && <span className="k-mkt-head__line">{description}</span>}
          </span>
          <span className="k-mkt-head__act">{actions}</span>
        </header>
      </InstalledItemPart>
      {plugin.recall && (
        <PluginRecallPanel plugin={plugin} recall={plugin.recall} onRemoved={back} />
      )}
      <StatusLine plugin={plugin} state={state} />
      {state === 'error' && (
        <div className="k-plug-banner" data-tone="danger" role="status">
          <Icon icon={Alert02Icon} size={16} />
          <span>
            <b>{t('plugin.diagnostics.crashBannerTitle')}</b>
            <small>
              {crashSummary
                ? t('plugin.diagnostics.latestError', { error: crashSummary })
                : t('plugin.page.crashed')}
            </small>
          </span>
          <Button
            size="md"
            variant="primary"
            loading={pluginUpdating}
            onClick={() => void setPluginOn(scope, plugin, true)}
          >
            {t('plugin.diagnostics.reEnable')}
          </Button>
        </div>
      )}

      <PluginProgramBanner plugin={plugin} />

      {plugin.held && (
        <div className="k-plug-banner" role="status">
          <Icon icon={Alert02Icon} size={16} />
          <span>
            <b>{heldWords(plugin).title}</b>
            <small>{heldWords(plugin).note}</small>
          </span>
          <Button size="md" variant="secondary" onClick={() => setUpdating(true)}>
            {t('plugin.row.viewUpdate')}
          </Button>
          <PluginUpdateDialog plugin={plugin} open={updating} onOpenChange={setUpdating} />
        </div>
      )}
      {!plugin.held && plugin.availableUpdate && (
        <div className="k-plug-banner" role="status">
          <Icon icon={Download01Icon} size={16} />
          <span>
            <b>
              {plugin.availableUpdate.version
                ? t('updates.availableVersionTitle', { version: plugin.availableUpdate.version })
                : t('updates.availableGenericTitle')}
            </b>
            <small>{t('updates.availableSafeNote')}</small>
          </span>
          <Button
            size="md"
            variant="primary"
            loading={pluginUpdating}
            onClick={() => void applyAvailablePluginUpdate(scope, plugin, () => setUpdating(true))}
          >
            {t('workflow.update.button')}
          </Button>
        </div>
      )}
      {!plugin.held && !plugin.availableUpdate && !plugin.skippedUpdate && listingId && (
        <ListedPluginUpdate plugin={plugin} listingId={listingId} />
      )}
      {!plugin.held && !plugin.availableUpdate && plugin.skippedUpdate && (
        <SkippedUpdateBanner plugin={plugin} skipped={plugin.skippedUpdate} />
      )}
      {plugin.updateError && !plugin.held && (
        <p className="k-mkt-stale" role="status">
          <span>{t('plugin.row.updateError', { error: plugin.updateError })}</span>
        </p>
      )}
      {plugin.skipped?.map((skill) => (
        <p key={skill.name} className="k-mkt-stale" role="status" data-selectable="">
          <span>{t('plugin.row.skippedSkill', { name: skill.name, from: skill.from })}</span>
        </p>
      ))}
      {plugin.development && (
        <p className="k-mkt-section-note k-plug-devnote">
          {t('plugin.row.devNote', {
            path: plugin.source.kind === 'local' ? homeShort(plugin.source.path) : '',
          })}
        </p>
      )}

      <PluginInstalledSide plugin={plugin} />

      <div className="k-mkt-body">
        <PluginBody
          plugin={plugin}
          state={state}
          logsHandle={logsHandle}
          focus={focus}
          flash={flash}
          onRemoved={back}
        />
      </div>
    </ListingFrame>
  )
}

/** A version the user skipped: named here, with the way to be reminded of it again. */
function SkippedUpdateBanner({
  plugin,
  skipped,
}: {
  plugin: InstalledKettuPlugin
  skipped: PluginSkippedUpdate
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const busy = useBusy(pluginBusy(plugin.id))
  const permissions = permissionRows(skipped.held?.permissions ?? []).map((row) =>
    row.domain
      ? t('installSheet.plugin.connectDomainTitle', { domain: row.domain })
      : t(row.nameKey as 'plugin.permission.tools.name'),
  )
  return (
    <div className="k-plug-banner" role="status">
      <Icon icon={InformationCircleIcon} size={16} />
      <span>
        <b>
          {skipped.version
            ? t('get.update.skippedTitle', { version: skipped.version })
            : t('get.update.skippedTitleNoVersion')}
        </b>
        <small>
          {permissions.length > 0
            ? t('get.update.skippedBodyPermissions', {
                permissions: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
                  permissions,
                ),
              })
            : t('get.update.skippedBody')}
        </small>
      </span>
      <Button
        size="md"
        variant="secondary"
        loading={busy}
        onClick={() => void restoreSkippedUpdate(scope, plugin)}
      >
        {t('get.update.restore')}
      </Button>
    </div>
  )
}

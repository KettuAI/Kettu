// Where an installed plugin shows up, on its page: the side panel, the @ menu, replies, Search, Bots
// and the agents its tools go to, each with a way there.

import { useState, type ReactNode } from 'react'
import {
  AiBrain01Icon,
  ArrowDown01Icon,
  AtIcon,
  CloudUploadIcon,
  DashboardSpeed02Icon,
  Link01Icon,
  Message01Icon,
  Search01Icon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { sortedBotsForHost } from '@shared/bot-sidebar-dedupe'
import { parseLinkPattern } from '@shared/plugin-refs'
import { slotOffered, slotSpec } from '@shared/plugin-slots'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { setEntryShown, useEntryShown } from '@renderer/features/slots/choices'
import { slotIcon } from '@renderer/features/slots/plugin-icon'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { formatMemoryLayerNames } from '@renderer/features/settings/memory-providers'
import { focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { currentLocale } from '@renderer/lib/i18n'
import { isMac, isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { openPluginMain } from '@renderer/stores/plugin-page'
import { setUsageView } from '@renderer/stores/usage'
import {
  openBotEditor,
  openBotManage,
  openPluginPane,
  openSession,
  openSettingsRow,
  openUsage,
  useViewStore,
} from '@renderer/stores/view'
import { PluginToolAgentsDialog } from './dialogs'
import { useAgentName } from './hooks'
import { MarketButton } from './market-ui'
import { Line, LinesShelf } from './plugin-lines'
import { pluginTitle } from './plugin-model'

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
    <Line icon={icon} title={title} note={[place, note].filter(Boolean).join(' · ')} end={end} />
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
export function PluginWhereSection({ plugin }: { plugin: InstalledKettuPlugin }) {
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
            <MarketButton
              look="quiet"
              onClick={() => {
                openSession(last.sessionId, last.projectPath)
                openPluginPane(last.sessionId, { pluginId: plugin.id, viewId: pane.id })
              }}
            >
              {t('plugin.where.openInSession')}
            </MarketButton>
          )
        }
      />,
    )
  }
  const slots = contents.slots ?? []
  for (const slot of slots) {
    // Overview was replaced by Inbox; `overview.card` stays accepted for compatibility without being shown.
    if (slot.slot === 'overview.card') continue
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
                <MarketButton
                  look="quiet"
                  onClick={() =>
                    openPluginMain({ hostId: scope.hostId, pluginId: plugin.id, viewId: view.id })
                  }
                >
                  {t('plugin.where.openPage')}
                </MarketButton>
              )}
              <SettingSwitch
                label={t('plugin.where.switch', { title })}
                checked={shown(entry)}
                onChange={(on) => setEntryShown(entry, on)}
              />
            </>
          ) : (
            t(notice ? 'plugin.where.itsComputer' : 'plugin.where.macOnly')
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
            <MarketButton look="quiet" onClick={openBotsEntries}>
              {t('plugin.where.openBots')}
            </MarketButton>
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
            <MarketButton look="quiet" onClick={() => openSettingsRow('sync', null, 'backend')}>
              {t('plugin.where.openSync')}
            </MarketButton>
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
          <MarketButton
            look="quiet"
            onClick={() => {
              setUsageView('quota')
              openUsage()
            }}
          >
            {t('plugin.where.openQuota')}
          </MarketButton>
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
          <MarketButton
            look="quiet"
            onClick={() => openHostSettingsRow(scope.hostId, 'memory', null, 'providers')}
          >
            {t('plugin.where.openMemory')}
          </MarketButton>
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
            <MarketButton
              aria-label={t('plugin.where.chooseAgents', { name: title })}
              onClick={() => setChoosing(true)}
            >
              {given}
              <Icon icon={ArrowDown01Icon} size={12} />
            </MarketButton>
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
  return <LinesShelf title={t('plugin.page.where')}>{rows}</LinesShelf>
}

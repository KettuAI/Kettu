import { useTranslation } from 'react-i18next'
import type { AgentId, HarnessId } from '@shared/thread'
import { shortAgo } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { AGENT_NAMES, agentName } from '@renderer/stores/agents'
import { shelfFolderName } from '@renderer/stores/artifact-shelf'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { listingTitle } from '@renderer/features/marketplace/model'
import { pluginPlace } from '@renderer/features/slots/place'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { providerName, useProvidersStore } from '@renderer/stores/providers'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useBotsStore } from '@renderer/stores/bots'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import type { HistoryPlace, SettingsPlace } from '@renderer/stores/view'
import { marketplaceScope, useMarketplaceScope } from '@renderer/stores/window-host'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// Bound to the namespace only: each call reads the language shown at the time.
const t = i18n.getFixedT(null, 'shell')

/** A place's name in the history's lists and tooltips, from what the stores hold now. */
export function placeTitle(place: HistoryPlace): string {
  switch (place.kind) {
    case 'session':
      return sessionTitle(useSessionsStore.getState().byId[place.sessionId] ?? {})
    case 'new':
      return t('history.places.newSession')
    case 'overview':
      return t('history.places.overview')
    case 'usage':
      return t('history.places.usage')
    case 'routines':
      return t('history.places.routines')
    case 'routine':
      if (place.routineId === null) return t('history.places.newRoutine')
      return useRoutinesStore.getState().byId[place.routineId]?.name ?? t('history.places.routines')
    case 'bot':
      return useBotsStore.getState().byId[place.botId]?.name ?? i18n.t('bots:title')
    case 'bot-settings':
      return t('history.places.botSettings', {
        name: useBotsStore.getState().byId[place.botId]?.name ?? i18n.t('bots:title'),
        page: i18n.t(`bots:manage.pages.${place.page}`),
      })
    case 'bot-edit':
      return place.botId
        ? (useBotsStore.getState().byId[place.botId]?.name ?? i18n.t('bots:editBot'))
        : i18n.t('bots:newBot')
    case 'artifacts':
      if (place.deleted) return t('history.places.recentlyDeleted')
      return (place.folder && shelfFolderName(place.folder)) || t('history.places.artifacts')
    case 'marketplace': {
      const scope = marketplaceScope(place.hostId)
      const title = place.item ? listingTitle(scope, place.item) : null
      return title
        ? t('history.places.marketplaceItem', { item: title })
        : t('history.places.marketplace')
    }
    case 'task':
      return useTasksStore.getState().summaries[place.taskId]?.title ?? t('history.places.task')
    case 'workflow-editor':
      return place.workflowId ?? i18n.t('session:newSession.workflow.label')
    case 'remote-desktop-hub':
      return i18n.t('remoteDesktop:title')
    case 'remote-desktop':
      return place.hostName
        ? `${i18n.t('remoteDesktop:title')} · ${place.hostName}`
        : i18n.t('remoteDesktop:title')
    case 'plugin-page':
      return (
        pluginPlace(usePluginSurfacesStore.getState(), place, i18n.language).title ??
        t('history.places.pluginPage')
      )
    case 'artifact': {
      const { list, deleted } = useArtifactsStore.getState()
      const found = [...(list ?? []), ...(deleted ?? [])].find((a) => a.id === place.id)
      return found?.title || t('history.places.artifact')
    }
    case 'settings': {
      const section = sectionName(place.section)
      const item = itemName(place)
      return item
        ? t('history.places.settingsItem', { section, item })
        : t('history.places.settings', { section })
    }
    case 'launch':
      return ''
  }
}

/** A place's name, kept current as its session, routine, task, artifact or listing is renamed. */
export function usePlaceTitle(place: HistoryPlace): string {
  useTranslation('shell')
  useSessionsStore((s) => (place.kind === 'session' ? s.byId[place.sessionId]?.title : null))
  useRoutinesStore((s) =>
    place.kind === 'routine' && place.routineId ? s.byId[place.routineId]?.name : null,
  )
  useBotsStore((s) =>
    place.kind === 'bot' ||
    place.kind === 'bot-settings' ||
    (place.kind === 'bot-edit' && place.botId)
      ? s.byId[place.botId!]?.name
      : null,
  )
  useArtifactsStore((s) => (place.kind === 'artifact' ? s.list : null))
  useTasksStore((s) => (place.kind === 'task' ? s.summaries[place.taskId]?.title : null))
  useProvidersStore((s) =>
    place.kind === 'settings' && place.section === 'providers' && place.item
      ? (s.byHost['']?.providers.find((p) => p.id === place.item)?.name ?? null)
      : null,
  )
  usePluginSurfacesStore((s) => (place.kind === 'plugin-page' ? s.byHost : null))
  const market = useMarketplaceScope(place.kind === 'marketplace' ? place.hostId : undefined)
  market.useMarketplaceStore((s) => (place.kind === 'marketplace' && place.item ? s.catalog : null))
  market.useMarketplaceStore((s) => (place.kind === 'marketplace' && place.item ? s.plugins : null))
  return placeTitle(place)
}

function sectionName(section: SettingsPlace['section']): string {
  return i18n.t(`settings:sections.${section}`)
}

/** The name of the item a Settings page shows, where the stores know it. */
function itemName({ section, item }: SettingsPlace): string | null {
  if (!item) return null
  // A part gathered into a section names its items `part:item` there.
  const at = item.indexOf(':')
  const part = at > 0 ? item.slice(0, at) : null
  const own = at > 0 ? item.slice(at + 1) : item
  switch (section) {
    case 'agents':
      return agentName(item as AgentId)
    case 'harnesses':
      return AGENT_NAMES[item as HarnessId] ?? null
    case 'providers':
      return providerName(item)
    case 'hosts':
      return otherHosts(useHostsStore.getState()).find((host) => host.id === item)?.name ?? null
    case 'remote':
      return part === 'hosts'
        ? (otherHosts(useHostsStore.getState()).find((host) => host.id === own)?.name ?? null)
        : (useRemoteStore.getState().status?.devices.find((d) => d.id === item)?.name ?? null)
    default:
      return null
  }
}

/** How long ago a place was left, for the history: "just now", "5 min", "2 h", then a day. */
export function placeAgo(at: number, now = Date.now()): string {
  const delta = Math.max(0, now - at)
  if (delta < MINUTE) return t('history.ago.now')
  if (delta < HOUR) return t('history.ago.minutes', { count: Math.floor(delta / MINUTE) })
  if (delta < DAY) return t('history.ago.hours', { count: Math.floor(delta / HOUR) })
  return shortAgo(at, now)
}

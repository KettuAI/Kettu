// What a plugin's script asks of the interface, as its host sends it to this window: a notice, one
// of its views, and another session or an artifact. The host lets the last two through only as the
// answer to a click in this window; a view nothing was clicked for is offered, never opened.

import { PuzzleIcon } from '@hugeicons/core-free-icons'
import type { HostEvent } from '@shared/agent-host'
import type { PluginUiRequest } from '@shared/plugin-slots'
import type { PluginViewTone } from '@shared/plugin-views'
import { dismissToast, showToast, type ToastTone } from '@renderer/components/ui/toast'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import { learnArtifactHost, sessionKeyForHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { hydrateSessionSummaryResult } from '@renderer/stores/archived-sessions'
import { receivePluginBadges } from '@renderer/stores/plugin-badges'
import { receivePluginItems } from '@renderer/stores/plugin-items'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openArtifact, openSession } from '@renderer/stores/view'
import { openPluginCompose } from './compose'
import { showPluginView } from './show-view'

const TONES: Record<PluginViewTone, ToastTone | undefined> = {
  neutral: undefined,
  info: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'warning',
}

/** The notice each plugin has on screen: a new one takes its place, so none can fill the screen. */
const shown = new Map<string, ReturnType<typeof showToast>>()

function notice(key: string, ...content: Parameters<typeof showToast>): void {
  const before = shown.get(key)
  if (before !== undefined) dismissToast(before)
  shown.set(key, showToast(...content))
}

async function showSession(sessionId: string, hostId: string | null): Promise<void> {
  const scopedId = sessionKeyForHost(sessionId, hostId) ?? sessionId
  const known = useSessionsStore.getState().byId[scopedId]
  const read = known ? null : await hydrateSessionSummaryResult(scopedId, hostId)
  const summary = known ?? (read?.status === 'found' ? read.summary : null)
  if (!summary) return
  if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot) {
    openBotChat(summary.bot.botId, summary.id)
  } else {
    openSession(summary.id, summary.projectPath)
  }
}

function answer(
  { pluginId, title, request }: { pluginId: string; title: string; request: PluginUiRequest },
  hostId: string | null,
): void {
  const surface = usePluginSurfacesStore
    .getState()
    .byHost[hostId ?? '']?.plugins.find((plugin) => plugin.pluginId === pluginId)
  const name = surface ? surfaceTitle(surface, i18n.language) : title
  const key = `${hostId ?? ''}/${pluginId}`
  switch (request.kind) {
    case 'toast': {
      const tone = TONES[request.tone]
      return notice(key, request.text, undefined, {
        description: name,
        ...(tone ? { tone } : { icon: PuzzleIcon }),
      })
    }
    case 'view': {
      const { view, params } = request
      const show = () => showPluginView({ hostId, pluginId, viewId: view, params })
      if (request.clicked) return show()
      return notice(
        key,
        i18n.t('plugin-views:slots.wantsView', { plugin: name }),
        { label: i18n.t('plugin-views:slots.show'), onClick: show },
        { icon: PuzzleIcon },
      )
    }
    case 'session':
      return void showSession(request.sessionId, hostId)
    case 'artifact':
      learnArtifactHost(request.artifactId, hostId)
      return openArtifact(request.artifactId)
    case 'compose':
      return openPluginCompose({ key, name, hostId, request, notice })
  }
}

/** Takes an event of a plugin's script; false for any other. */
export function receivePluginUiEvent(event: HostEvent, hostId: string | null): boolean {
  if (event.type === 'plugins.badges') receivePluginBadges(hostId, event.badges)
  else if (event.type === 'plugins.ui') answer(event, hostId)
  else if (event.type === 'plugins.items')
    receivePluginItems({ ...event, hostId }, event.shows, event)
  else return false
  return true
}

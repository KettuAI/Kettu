// The toast every get ends with: what was got, where it went, who can use it and when, one primary
// action that starts using it, and Undo.

import { missingSettings, settingTitle, type InstalledKettuPlugin } from '@shared/plugins'
import { pausedBotStaysVisible } from '@shared/sidebar-bots'
import { currentNewSessionDraft } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { flushDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { agentName } from '@renderer/stores/agents'
import { resolveHostLabel } from '@renderer/stores/hosts'
import type { HostScope } from '@renderer/stores/host-scope'
import { useBotsStore } from '@renderer/stores/bots'
import { openBotAvatarPicker, openNewSession, useViewStore } from '@renderer/stores/view'
import { create } from 'zustand'
import { chooseWorkflow } from '@renderer/features/session/new-session/workflow-choice'
import type { AgentChoice } from './actions'
import { pluginTitle } from './plugin-model'

// Bound to the namespace only: each call reads the language shown at the time.
const t = i18n.getFixedT(null, 'marketplace')

export interface ReadyAction {
  label: string
  onClick: () => void
}

/** Who has it from the next session on, and on which computer when that is not this one. */
export function readyWho(hostId: string | null, agents: AgentChoice): string {
  const host = hostId === null ? null : resolveHostLabel(hostId)
  // Only chosen Bots have it, which their settings show.
  if (agents !== 'all' && agents.length === 0) return host ?? ''
  const who =
    agents === 'all'
      ? t('market.get.newSessions')
      : t('market.get.someAgents', {
          agents: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
            agents.map((id) => agentName(id, hostId)),
          ),
        })
  return [host, who].filter(Boolean).join(' · ')
}

/** Opens New session on the host the item went to, with `text` written in its field. */
export function tryInNewSession(hostId: string | null, text?: string): void {
  openNewSession(null, null, false, hostId)
  if (!text) return
  const draftKey = currentNewSessionDraft()
  const draft = readDraft(draftKey)
  writeDraft(draftKey, draft.trim() ? `${draft}\n\n${text}` : text)
  flushDraft(draftKey)
  emitAppEvent({ kind: 'draft-written', draft: draftKey })
}

/** Opens New session with the workflow chosen, in the project selected now. */
export function startRequestWith(workflowId: string): void {
  const projectPath = useViewStore.getState().projectPath
  if (projectPath !== null) chooseWorkflow(projectPath, workflowId)
  openNewSession(projectPath, null)
}

export const tryAction = (hostId: string | null): ReadyAction => ({
  label: t('market.get.tryIt'),
  onClick: () => tryInNewSession(hostId),
})

/** The ready toast: the title, a line where there is more to know, the primary action and Undo. */
export function readyToast(
  title: string,
  detail: string | undefined,
  primary?: ReadyAction,
  undo?: () => void,
): void {
  toast(title, primary, {
    tone: 'success',
    ...(detail ? { description: detail } : {}),
    ...(undo ? { secondaryAction: { label: t('get.ready.undo'), onClick: undo } } : {}),
  })
}

/** A skill or MCP server: ready in new sessions for its agents, tried in one. */
export function agentItemReady(
  scope: HostScope,
  name: string,
  agents: AgentChoice,
  undo?: () => void,
  connected = false,
): void {
  readyToast(
    t(connected ? 'market.get.connected' : 'market.get.installed', { name }),
    readyWho(scope.hostId, agents),
    tryAction(scope.hostId),
    undo,
  )
}

/** A plugin: ready, or the setting it still needs, with the way to it when its page is not open. */
export function pluginReady(
  plugin: InstalledKettuPlugin,
  open: (() => void) | undefined,
  undo?: () => void,
): void {
  const locale = currentLocale()
  const missing = missingSettings(plugin)
  readyToast(
    t('market.get.installed', { name: pluginTitle(plugin.contents, locale) }),
    missing.length > 0
      ? t('get.ready.pluginNeeds', {
          setting: new Intl.ListFormat(locale, { type: 'conjunction' }).format(
            missing.map((setting) => settingTitle(setting, locale)),
          ),
        })
      : undefined,
    open && missing.length > 0 ? { label: t('market.do.setUp'), onClick: open } : undefined,
    undo,
  )
}

/** Whether the dialog that asks which Bot gets a new avatar is open. */
export const useBotAvatarChooser = create<{ open: boolean }>(() => ({ open: false }))

/** With one Bot, opens its avatar picker; with more, asks which Bot first. */
export function chooseBotAvatar(): void {
  const all = Object.values(useBotsStore.getState().byId)
  const hidePaused = useViewStore.getState().hidePausedBots
  const filtered = hidePaused ? all.filter((bot) => pausedBotStaysVisible(bot)) : all
  const bots = filtered.length > 0 ? filtered : all
  if (bots.length === 1) openBotAvatarPicker(bots[0]!.id)
  else if (bots.length > 1) useBotAvatarChooser.setState({ open: true })
}

/** An avatar pack: a Bot can wear it now. */
export function avatarPackReady(name: string, undo?: () => void): void {
  const hasBots = Object.keys(useBotsStore.getState().byId).length > 0
  readyToast(
    t('market.get.installed', { name }),
    undefined,
    hasBots ? { label: t('market.do.giveToBot'), onClick: chooseBotAvatar } : undefined,
    undo,
  )
}

/** A workflow, installed and approved: started with it right away. */
export function workflowReady(name: string, workflowId: string, undo?: () => void): void {
  readyToast(
    t('market.get.approved', { name }),
    undefined,
    { label: t('market.do.startRequest'), onClick: () => startRequestWith(workflowId) },
    undo,
  )
}

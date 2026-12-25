// The toast every get ends with: what was got, where it went, who can use it and when, one primary
// action that starts using it, and Undo.

import { missingSettings, settingTitle, type InstalledKettuPlugin } from '@shared/plugins'
import { pausedBotStaysVisible } from '@shared/sidebar-bots'
import { toast } from '@renderer/components/ui/toast'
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

/** Where an item went and who can use it: "Every agent on This Mac", or the agents' names. */
export function readyWho(hostId: string | null, agents: AgentChoice): string {
  const host = resolveHostLabel(hostId)
  if (agents === 'all') return t('get.ready.forAll', { host })
  // Only chosen Bots have it, which their settings show.
  if (agents.length === 0) return host
  const names = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
    agents.map((id) => agentName(id, hostId)),
  )
  return t('get.ready.forAgents', { host, agents: names })
}

/** Opens New session on the host the item went to. */
export function tryInNewSession(hostId: string | null): void {
  openNewSession(null, null, false, hostId)
}

/** Opens New session with the workflow chosen, in the project selected now. */
export function startRequestWith(workflowId: string): void {
  const projectPath = useViewStore.getState().projectPath
  if (projectPath !== null) chooseWorkflow(projectPath, workflowId)
  openNewSession(projectPath, null)
}

export const tryAction = (hostId: string | null): ReadyAction => ({
  label: t('get.ready.tryNewSession'),
  onClick: () => tryInNewSession(hostId),
})

/** The ready toast: the title, a line of where, who and when, the primary action and Undo. */
export function readyToast(
  title: string,
  detail: string,
  primary?: ReadyAction,
  undo?: () => void,
): void {
  toast(title, primary, {
    tone: 'success',
    description: detail,
    ...(undo ? { secondaryAction: { label: t('get.ready.undo'), onClick: undo } } : {}),
  })
}

/** A skill or MCP server: ready in new sessions for its agents, tried in one. */
export function agentItemReady(
  scope: HostScope,
  name: string,
  agents: AgentChoice,
  undo?: () => void,
): void {
  readyToast(
    t('get.ready.installed', { name }),
    `${readyWho(scope.hostId, agents)} · ${t('get.ready.whenNewSession')}`,
    tryAction(scope.hostId),
    undo,
  )
}

/**
 * A plugin: where it went and whether it runs in the sandbox, or the setting it still needs, with
 * Get started (or Go to settings while a required setting is empty) when its page is not open.
 */
export function pluginReady(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  open: (() => void) | undefined,
  undo?: () => void,
): void {
  const locale = currentLocale()
  const name = pluginTitle(plugin.contents, locale)
  const host = resolveHostLabel(scope.hostId)
  const missing = missingSettings(plugin)
  const detail =
    missing.length > 0
      ? t('get.ready.pluginNeeds', {
          setting: new Intl.ListFormat(locale, { type: 'conjunction' }).format(
            missing.map((setting) => settingTitle(setting, locale)),
          ),
        })
      : plugin.contents.script
        ? t('get.ready.pluginSandbox', { host })
        : t('get.ready.pluginWhere', { host })
  readyToast(
    t('get.ready.installed', { name }),
    detail,
    open
      ? {
          label: missing.length > 0 ? t('get.ready.goToSettings') : t('get.ready.getStarted'),
          onClick: open,
        }
      : undefined,
    undo,
  )
}

/** An avatar pack: where it went, and Bot settings, where a Bot puts it on. */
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

export function avatarPackReady(scope: HostScope, name: string, undo?: () => void): void {
  const hasBots = Object.keys(useBotsStore.getState().byId).length > 0
  readyToast(
    t('get.ready.installed', { name }),
    t('get.ready.avatarWhere', { host: resolveHostLabel(scope.hostId) }),
    hasBots ? { label: t('get.ready.goToBotSettings'), onClick: chooseBotAvatar } : undefined,
    undo,
  )
}

/** A workflow, installed and approved: ready for new requests, started with it right away. */
export function workflowReady(name: string, workflowId: string, undo?: () => void): void {
  readyToast(
    t('get.ready.approved', { name }),
    t('get.ready.whenNewRequest'),
    { label: t('get.ready.startRequest'), onClick: () => startRequestWith(workflowId) },
    undo,
  )
}

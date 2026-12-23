// The explanation in the composer's permission menu: what the mode chosen there, or the level that
// holds instead of it, lets the agent do.

import { useTranslation } from 'react-i18next'
import {
  BOT_GATED_HARNESSES,
  botChatLevel,
  shouldBotChatInheritAgentStartMode,
  type BotChat,
  type BotGrantLevel,
  type BotView,
} from '@shared/bots'
import { grantLevelOfScope } from '@shared/bot-grants'
import { harnessOf } from '@shared/agents'
import {
  botLevelEffect,
  forBot,
  modeEffect,
  scopeEffect,
  type PermissionEffect as Effect,
} from '@shared/permission-effects'
import { botModeAllowedByCeiling } from '@shared/permission-modes'
import type { AgentId, ConfigOption } from '@shared/thread'
import { usePluginsApprove } from '@renderer/stores/plugin-surfaces'
import { useSessionsStore } from '@renderer/stores/sessions'
import { PermissionEffect, WorkflowPermissionEffect } from './permission-effect'
import { usePermissionsKnown } from './permissions-known'

/** What New session's mode lets the agent do; a workflow's level goes by each step's agent. */
export function NewSessionModeEffect({
  hostId,
  agentId,
  mode,
  config,
  workflow,
}: {
  hostId: string | null
  agentId: AgentId
  mode: string
  config: readonly ConfigOption[] | null | undefined
  workflow: boolean
}) {
  const plugins = usePluginsApprove(hostId)
  if (!usePermissionsKnown(hostId)) return null
  if (workflow && mode !== 'full-access') return <WorkflowPermissionEffect />
  return (
    <PermissionEffect
      place="menu"
      effect={modeEffect(agentId, mode, config ?? [])}
      plugins={plugins}
    />
  )
}

/** What a session's mode lets its agent do, as its host tells which rules answer for it. */
export function SessionModeEffect({
  hostId,
  sessionId,
  agentId,
  mode,
  current,
  config,
  bot,
  ceiling,
}: {
  hostId: string | null
  sessionId: string
  agentId: AgentId
  /** The mode shown, which may be a pick the host has yet to take. */
  mode: string
  /** The mode the host reports. */
  current: string
  config: readonly ConfigOption[]
  /** Whether it is a Bot's session. */
  bot: boolean
  /** The most an outside Bot chat may do. */
  ceiling: BotGrantLevel
}) {
  const { t } = useTranslation(['permissions', 'bots'])
  const permission = useSessionsStore((s) => s.byId[sessionId]?.permission)
  // Plugins see the requests of the user's own sessions alone.
  const users = useSessionsStore((s) => s.byId[sessionId]?.origin === 'user')
  const plugins = usePluginsApprove(hostId) && users
  // An older host, or rules beside the mode: nothing true could be said from here.
  if (!permission) return null
  const own = (effect: Effect) => (bot ? forBot(effect) : effect)
  // A Bot's chat follows its scope until the user picks a mode.
  if (permission.scope && mode === current) {
    const level = grantLevelOfScope(permission.scope.level)
    return (
      <PermissionEffect
        place="menu"
        effect={own(scopeEffect(agentId, permission.scope))}
        source={t('permissions:source.botScope', { level: t(`bots:grants.levels.${level}`) })}
      />
    )
  }
  if (!botModeAllowedByCeiling(agentId, mode, ceiling)) {
    return (
      <PermissionEffect
        place="menu"
        effect={botLevelEffect(agentId, ceiling)}
        source={t('permissions:source.botCeiling', { level: t(`bots:grants.levels.${ceiling}`) })}
      />
    )
  }
  return (
    <PermissionEffect
      place="menu"
      effect={own(modeEffect(agentId, mode, config))}
      plugins={plugins}
    />
  )
}

/** What a Bot's chat not started yet will let its agent do. */
export function BotStartModeEffect({
  hostId,
  bot,
  chat,
  agentId,
  mode,
  picked,
  startMode,
  config,
}: {
  hostId: string | null
  bot: BotView
  chat: BotChat
  agentId: AgentId
  /** The mode shown. */
  mode: string
  /** Whether the user picked it. */
  picked: boolean
  /** The mode the agent's new sessions start in, which a chat without a level takes. */
  startMode: string | undefined
  config: readonly ConfigOption[] | null | undefined
}) {
  const { t } = useTranslation(['permissions', 'bots'])
  if (!usePermissionsKnown(hostId)) return null
  const level = botChatLevel(bot, chat)
  const native = picked || (!!startMode && shouldBotChatInheritAgentStartMode(bot, chat))
  if (!native && level !== 'full' && BOT_GATED_HARNESSES.has(harnessOf(agentId))) {
    return (
      <PermissionEffect
        place="menu"
        effect={botLevelEffect(agentId, level)}
        source={t('permissions:source.botScope', { level: t(`bots:grants.levels.${level}`) })}
      />
    )
  }
  return <PermissionEffect place="menu" effect={forBot(modeEffect(agentId, mode, config ?? []))} />
}

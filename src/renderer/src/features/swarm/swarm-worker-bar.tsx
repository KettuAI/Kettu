import { useCallback, useMemo } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { SessionSummary } from '@shared/agent-host'
import {
  assignSwarmMemberColors,
  swarmMemberColorOf,
  type SwarmMemberColorKey,
  type SwarmMemberInfo,
} from '@shared/swarm'
import type { SessionView } from '@shared/thread'
import { backTo } from '@renderer/app/history'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { openBotChat, selectBotChatSession } from '@renderer/features/bots/open-bot-chat'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { ContextButton } from '@renderer/features/session/composer/usage'
import { useSessionView } from '@renderer/features/session/use-thread'
import { AgentWorktreeLine } from '@renderer/features/session/worktree/worktree-tag'
import { Glyph } from '@renderer/features/shell/glyph'
import { openBotSwarm } from '@renderer/stores/bot-panel'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'
import { SwarmMemberAvatar } from './swarm-avatar'
import { resolveSwarmModelLabel, type ResolvedSwarmModelLabel } from './swarm-model'
import { useSwarmContext } from './use-swarm'
import './swarm.css'

/** Navigates back to the Swarm's Coordinator session while preserving an open Swarm side pane. */
function useGoCoordinator(sessionId: string, coordinatorSessionId: string) {
  const coordinator = useSessionsStore((s) => s.byId[coordinatorSessionId])
  const goCoordinator = useCallback(() => {
    if (!coordinator) return
    const keepSwarmOpen = useViewStore.getState().sidePane[sessionId] === 'swarm'
    const botId =
      coordinator.origin === 'bot_main' && !coordinator.archivedAt
        ? (coordinator.bot?.botId ?? null)
        : null
    if (botId) {
      backTo({ kind: 'bot', botId }, () => openBotChat(botId, coordinator.id))
      selectBotChatSession(botId, coordinator.id)
      if (keepSwarmOpen) openBotSwarm(coordinator.id, botId)
      return
    }
    backTo({ kind: 'session', sessionId: coordinator.id }, () =>
      openSession(coordinator.id, coordinator.projectPath),
    )
    if (keepSwarmOpen) toggleSidePane(coordinator.id, 'swarm', true)
  }, [coordinator, sessionId])
  return { coordinator, goCoordinator }
}

/** Resolves a member's consistent Swarm palette key from the Coordinator's snapshot. */
function useSwarmMemberColorKey(sessionId: string, memberName: string): SwarmMemberColorKey {
  const { snapshot } = useSwarmContext(sessionId)
  return useMemo(() => {
    const members = snapshot?.members
    if (!members || members.length === 0) return 'purple'
    const colors = assignSwarmMemberColors(members)
    return swarmMemberColorOf(colors, memberName)
  }, [snapshot?.members, memberName])
}

/**
 * Single-line tray row mounted inside `ComposerTray` above a direct-promptable Swarm worker's
 * native Session `Composer`, identifying the recipient and reminding that DMs stay private.
 */
export function SwarmWorkerTrayRow({
  sessionId,
  swarmMember,
}: {
  sessionId: string
  swarmMember: SwarmMemberInfo
}) {
  const { t } = useTranslation('session')
  const { coordinator, goCoordinator } = useGoCoordinator(
    sessionId,
    swarmMember.coordinatorSessionId,
  )
  const colorKey = useSwarmMemberColorKey(sessionId, swarmMember.name)
  const badgeLabel = t('swarm.workerBar.dmBadge', { name: swarmMember.name })
  const roleLabel = t(`swarm.role.${swarmMember.role}`)
  const privateHint = t('swarm.workerBar.privateHint')
  const subText = `${roleLabel} · ${privateHint}`

  return (
    <div
      className="ks-tray__section"
      data-section="swarm-worker"
      data-swarm-worker-dm={swarmMember.name}
    >
      <div className="ks-row">
        <span className="ks-row__mark" aria-hidden>
          <SwarmMemberAvatar name={swarmMember.name} colorKey={colorKey} size={16} />
        </span>
        <span className="ks-row__text" title={`${badgeLabel} · ${subText}`}>
          <b>{badgeLabel}</b>
          <i aria-hidden>·</i>
          <span className="ks-row__sub">{subText}</span>
        </span>
        {coordinator && (
          <div className="ks-row__end">
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--quiet"
              onClick={goCoordinator}
            >
              {t('swarm.workerBar.backToCoordinator')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Model control in the Swarm worker's `Composer` tools row, matching `.ui-ccc__model`.
 * Because Swarm worker models are governed by the Coordinator via `swarm(action="model")`,
 * opening the menu explains this and offers a one-click prefill into the Coordinator composer.
 */
export function SwarmWorkerModelControl({
  session,
  swarmMember,
  hostId,
  model,
}: {
  session: SessionView
  swarmMember: SwarmMemberInfo
  hostId: string | null
  model: ResolvedSwarmModelLabel | null
}) {
  const { t } = useTranslation('session')
  const ctx = useSwarmContext(session.id)
  const agentDot = useAgentDot(session.agentId, hostId)
  const rawModel = swarmMember.model ?? session.subagent?.model ?? null
  const displayName = model?.name ?? rawModel ?? t('swarm.workerBar.defaultModel')
  const displayDetail = model?.detail ?? null
  const fullLabel = displayDetail ? `${displayName} · ${displayDetail}` : displayName

  return (
    <div data-composer-own className="contents">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="ui-ccc__model ksw-model-trigger"
              aria-label={t('swarm.workerBar.modelMenuLabel', {
                name: swarmMember.name,
                model: fullLabel,
              })}
              title={rawModel ?? fullLabel}
            />
          }
        >
          <span className="ui-ccc__model-face">
            <span className="ui-ccc__model-logo" aria-hidden="true">
              <AgentDotWrap color={agentDot} size={14}>
                <AgentMark agent={session.agentId} size={14} hostId={hostId} />
              </AgentDotWrap>
            </span>
            <span className="ui-ccc__model-name" dir="auto">
              {displayName}
            </span>
            {displayDetail && <span className="ui-ccc__model-detail">{displayDetail}</span>}
          </span>
          <span className="ui-ccc__chevron" aria-hidden="true">
            <Glyph icon={ArrowDown01Icon} size={14} />
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-72">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="truncate">{fullLabel}</DropdownMenuLabel>
            <p className="px-2 pb-1.5 text-[11.5px] leading-4 text-tertiary">
              {t('swarm.workerBar.modelManagedHint', { name: swarmMember.name })}
            </p>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() =>
              ctx.prefillCoordinatorAction('switch-model', {
                name: swarmMember.name,
                model: swarmMember.model,
              })
            }
          >
            <Glyph icon={ArrowDataTransferHorizontalIcon} size={14} />
            <span>{t('swarm.workerBar.askSwitchModel')}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/**
 * Read-only footer bar for a permanently removed (`killed`) Swarm worker, matching `SubagentBar`
 * and `ArchivedComposer` on `.ks-bar` with the same quiet bottom metadata tray.
 */
export function SwarmWorkerKilledBar({
  summary,
  session,
  swarmMember,
}: {
  summary: SessionSummary
  session: SessionView | undefined
  swarmMember: SwarmMemberInfo
}) {
  const { t } = useTranslation('session')
  const { coordinator, goCoordinator } = useGoCoordinator(
    summary.id,
    swarmMember.coordinatorSessionId,
  )
  const colorKey = useSwarmMemberColorKey(summary.id, swarmMember.name)
  const parentConfig = useSessionView(swarmMember.coordinatorSessionId)?.config
  const ownModel = swarmMember.model ?? session?.subagent?.model ?? null
  const resolved = resolveSwarmModelLabel(parentConfig, ownModel)
  const modelLabel = resolved
    ? resolved.detail
      ? `${resolved.name} · ${resolved.detail}`
      : resolved.name
    : null
  const usage = session?.usage && session.usage.size > 0 ? session.usage : null
  const hostId = hostOfSession(summary)

  return (
    <div className="flex flex-col" data-swarm-worker-killed="">
      <div className="ks-bar">
        <SwarmMemberAvatar name={swarmMember.name} colorKey={colorKey} size={16} />
        <p className="min-w-0 flex-1 truncate">
          <Trans
            t={t}
            i18nKey="swarm.workerBar.killedNotice"
            values={{ name: swarmMember.name }}
            components={{ b: <b /> }}
          />
        </p>
        {coordinator && (
          <Button variant="outline" className="ks-btn" onClick={goCoordinator}>
            <HugeiconsIcon
              icon={ArrowLeft02Icon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
            />
            {t('swarm.workerBar.backToCoordinator')}
          </Button>
        )}
      </div>
      <div className="flex min-h-9 items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          {summary.agentWorktree && <AgentWorktreeLine worktree={summary.agentWorktree} />}
        </div>
        {(usage || modelLabel) && (
          <span className="kettu-tray__group kettu-tray__group--end pt-1">
            <TrayStyles />
            {modelLabel && (
              <span className="ui-as-tray-link" data-static="" title={ownModel ?? modelLabel}>
                <AgentMark agent={summary.agentId} size={13} hostId={hostId} />
                <span className="kettu-tray-link__text">{modelLabel}</span>
              </span>
            )}
            {usage && (
              <AgentMarkHost.Provider value={hostId}>
                <ContextButton
                  sessionId={summary.id}
                  agentId={summary.agentId}
                  idle
                  closed={summary.status === 'closed'}
                  reports={false}
                  direct={false}
                  live={false}
                  usage={usage}
                  limits={[]}
                  holding={[]}
                  account={null}
                  model={modelLabel}
                  subagent
                />
              </AgentMarkHost.Provider>
            )}
          </span>
        )}
      </div>
    </div>
  )
}

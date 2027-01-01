import { useState } from 'react'
import { ArrowLeft02Icon, StopIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { ConfigOption } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { backToSession, botOfChatSession } from '@renderer/features/bots/open-bot-chat'
import { errorMessage, host } from '@renderer/lib/host'
import { sessionFolder } from '@renderer/lib/session-folder'
import { agentName } from '@renderer/stores/agents'
import { openBotSwarm } from '@renderer/stores/bot-panel'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { toggleSidePane, useViewStore } from '@renderer/stores/view'
import { ComposerFoot } from './composer/composer-foot'
import type { SessionHead } from './session-head'
import { subagentRan, useSubagentNames } from './subagent/model'

const NO_CONFIG: ConfigOption[] = []

/**
 * In place of the composer: the agent drives a sub-agent, so you can only stop it or go back. Under
 * it is the composer's own tray, with the model the composer would name.
 */
export function SubagentBar({
  summary,
  session,
}: {
  summary: SteadySummary
  session: SessionHead | undefined
}) {
  const { t } = useTranslation('session')
  const parent = useSessionsStore((s) => (summary.parentId ? s.byId[summary.parentId] : undefined))
  const ran = useSubagentNames(summary.parentId, subagentRan(session?.subagent))
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const running = summary.status === 'running' || summary.status === 'awaiting_permission'
  const canStop = running && !!session?.subagent?.canCancel
  const parentTitle = parent ? sessionTitle(parent) : ''
  const hostId = hostOfSession(summary)
  const agent = agentName(summary.agentId, hostId)

  const stop = async () => {
    setStopping(true)
    setError(null)
    try {
      await host('sessions.cancel', { sessionId: summary.id })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setStopping(false)
    }
  }

  return (
    <div className="ks-bar-tray">
      <div className="ks-bar">
        <AgentMark agent={summary.agentId} size={17} hostId={hostId} className="shrink-0" />
        <p className="min-w-0 flex-1 truncate">
          {parent ? (
            <Trans
              t={t}
              i18nKey="subagentBar.runsFor"
              values={{ agent }}
              components={{
                parent: <b>{parentTitle}</b>,
              }}
            />
          ) : (
            <Trans
              t={t}
              i18nKey="subagentBar.runsForParent"
              values={{ agent }}
              components={{ parent: <b /> }}
            />
          )}
        </p>
        {canStop && (
          <Button
            variant="destructive-tint"
            className="ks-btn ks-btn--stop"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? (
              <Spinner data-icon="inline-start" className="size-3.5" />
            ) : (
              <HugeiconsIcon
                icon={StopIcon}
                strokeWidth={1.9}
                aria-hidden
                data-icon="inline-start"
                className="size-3.5"
              />
            )}
            {t('subagentBar.stop')}
          </Button>
        )}
        {parent && (
          <Button
            variant="outline"
            className="ks-btn"
            aria-label={t('subagentBar.back', { title: parentTitle })}
            onClick={() => {
              const keepSwarmOpen = useViewStore.getState().sidePane[summary.id] === 'swarm'
              backToSession(parent)
              if (!keepSwarmOpen) return
              const botId = botOfChatSession(parent)
              if (botId) openBotSwarm(parent.id, botId)
              else toggleSidePane(parent.id, 'swarm', true)
            }}
          >
            <HugeiconsIcon
              icon={ArrowLeft02Icon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
            />
            {t('subagentBar.backShort')}
          </Button>
        )}
      </div>
      <ComposerFoot
        sessionId={summary.id}
        projectPath={summary.projectPath}
        folder={sessionFolder(summary)}
        isBotMain={false}
        agentWorktree={summary.agentWorktree ?? null}
        shownError={error}
        agentId={summary.agentId}
        limitAgentId={null}
        agentName={agent}
        hostId={hostId}
        config={session?.config ?? NO_CONFIG}
        agentAccount={null}
        limitAgentAccount={null}
        activeRunning={running}
        starting={summary.status === 'starting'}
        closed={summary.status === 'closed'}
        reports={false}
        direct={false}
        live={false}
        estimates={undefined}
        limitModel={undefined}
        activeProviderId={null}
        providerLimitModel={undefined}
        model={ran.model}
        subagent
        ran={ran}
      />
    </div>
  )
}

import { useCallback, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft02Icon, ArrowUp02Icon, GitForkIcon, StopIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { SwarmMemberInfo } from '@shared/swarm'
import type { SessionView } from '@shared/thread'
import { backTo } from '@renderer/app/history'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { openBotChat, selectBotChatSession } from '@renderer/features/bots/open-bot-chat'
import { SubagentBar } from '@renderer/features/session/subagent-bar'
import { errorMessage, host } from '@renderer/lib/host'
import { openBotSwarm } from '@renderer/stores/bot-panel'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'
import { resolveSwarmWorkerBarMode } from './swarm-model'
import { useSwarmContext } from './use-swarm'
import './swarm.css'

/**
 * D3 · Swarm Worker 子会话底栏：
 * - `killed` 成员：只读移除横条 + 返回 Coordinator 主会话按钮；
 * - 未移除且支持直连（`directPromptable && !killed && !archived && !away`）：轻量私信输入框 + 身份与安全操作栏；
 * - 其他只读降级态（已归档、远端离线或不支持直连）：回退原有 `SubagentBar`。
 */
export function SwarmWorkerBar({
  summary,
  session,
  swarmMember,
  archived,
  away,
}: {
  summary: SessionSummary
  session: SessionView | undefined
  swarmMember: SwarmMemberInfo
  archived: boolean
  away: boolean
}) {
  const { t, i18n } = useTranslation('session')
  const ctx = useSwarmContext(summary.id)
  const coordinator = useSessionsStore((s) => s.byId[swarmMember.coordinatorSessionId])
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const running = summary.status === 'running' || summary.status === 'awaiting_permission'
  const canStop = running && !!session?.subagent?.canCancel

  const goCoordinator = useCallback(() => {
    if (!coordinator) return
    const keepSwarmOpen = useViewStore.getState().sidePane[summary.id] === 'swarm'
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
  }, [coordinator, summary.id])

  const sendDirectMessage = useCallback(async () => {
    const trimmed = text.trim()
    if (!trimmed || sending) return
    setSending(true)
    setError(null)
    setText('')
    try {
      await host('sessions.queue', {
        sessionId: summary.id,
        content: [{ type: 'text', text: trimmed }],
        ...(i18n.language ? { language: i18n.language } : {}),
      })
    } catch (caught: unknown) {
      setText(trimmed)
      setError(errorMessage(caught))
    } finally {
      setSending(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }, [text, sending, summary.id, i18n.language])

  const stopWorker = useCallback(async () => {
    setStopping(true)
    setError(null)
    try {
      await host('sessions.cancel', { sessionId: summary.id })
    } catch (caught: unknown) {
      setError(errorMessage(caught))
    } finally {
      setStopping(false)
    }
  }, [summary.id])

  const mode = resolveSwarmWorkerBarMode({ swarmMember, archived, away })

  // 已移除成员：严格只读，不可再发私信。
  if (mode === 'killed') {
    return (
      <div className="ksw-worker-readonly" data-swarm-worker-killed="">
        <span className="ksw-dot ksw-dot--muted" />
        <p className="ksw-worker-readonly__text">
          <Trans
            t={t}
            i18nKey="swarm.workerBar.killedNotice"
            values={{ name: swarmMember.name }}
            components={{ b: <b /> }}
          />
        </p>
        {coordinator && (
          <Button variant="outline" size="compact" onClick={goCoordinator}>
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
    )
  }

  // 不支持直连或会话不可写时回退原生只读 SubagentBar。
  if (mode === 'readonly') {
    return <SubagentBar summary={summary} session={session} />
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault()
      void sendDirectMessage()
    }
  }

  const workspaceLabel = t(`swarm.workspace.${swarmMember.workspaceMode}`)
  const roleLabel = t(`swarm.role.${swarmMember.role}`)

  return (
    <div className="ksw-worker-dm" data-swarm-worker-dm={swarmMember.name}>
      <div className="ksw-worker-banner">
        <div className="ksw-worker-banner__meta">
          <span className="ksw-badge ksw-badge--accent">
            {t('swarm.workerBar.dmBadge', { name: swarmMember.name })}
          </span>
          <span className="ksw-badge ksw-badge--sm ksw-badge--muted">{roleLabel}</span>
          <span className="inline-flex items-center gap-1">
            <HugeiconsIcon icon={GitForkIcon} strokeWidth={1.9} className="size-3" aria-hidden />
            {workspaceLabel}
          </span>
          <span aria-hidden>·</span>
          <span>{t('swarm.workerBar.privateHint')}</span>
        </div>
        <div className="ksw-worker-banner__acts">
          <button
            type="button"
            className="ksw-btn"
            onClick={() =>
              ctx.prefillCoordinatorAction('switch-model', {
                name: swarmMember.name,
                model: swarmMember.model,
              })
            }
          >
            {t('swarm.workerBar.askSwitchModel')}
          </button>
          {coordinator && (
            <button type="button" className="ksw-btn" onClick={goCoordinator}>
              {t('swarm.workerBar.backToCoordinator')}
            </button>
          )}
        </div>
      </div>

      <div className="ksw-worker-box">
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={sending}
          className="ksw-worker-box__input"
          placeholder={t('swarm.workerBar.placeholder', { name: swarmMember.name })}
          aria-label={t('swarm.workerBar.inputLabel', { name: swarmMember.name })}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="ksw-worker-box__bar">
          <div className="ksw-worker-box__left">
            <span className="inline-flex items-center gap-1.5">
              <AgentMark agent={summary.agentId} size={13} hostId={hostOfSession(summary)} />
              <span>{swarmMember.model || t('swarm.workerBar.defaultModel')}</span>
            </span>
            <span aria-hidden>·</span>
            <span>{t('swarm.workerBar.acpDirect')}</span>
          </div>
          <div className="ksw-worker-box__actions">
            {canStop && (
              <Button
                variant="destructive-tint"
                size="compact"
                disabled={stopping}
                onClick={() => void stopWorker()}
              >
                {stopping ? (
                  <Spinner data-icon="inline-start" className="size-3" />
                ) : (
                  <HugeiconsIcon
                    icon={StopIcon}
                    strokeWidth={1.9}
                    aria-hidden
                    data-icon="inline-start"
                    className="size-3"
                  />
                )}
                {t('subagentBar.stop')}
              </Button>
            )}
            <button
              type="button"
              className="ksw-worker-send"
              disabled={sending || text.trim() === ''}
              onClick={() => void sendDirectMessage()}
            >
              {sending ? (
                <Spinner className="size-3" />
              ) : (
                <HugeiconsIcon
                  icon={ArrowUp02Icon}
                  strokeWidth={2}
                  className="size-3.5"
                  aria-hidden
                />
              )}
              <span>{t('swarm.workerBar.send')}</span>
            </button>
          </div>
        </div>
      </div>

      {error && (
        <p role="alert" className="truncate px-2 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  )
}

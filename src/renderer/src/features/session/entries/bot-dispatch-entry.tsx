// Dispatch Card rendered inside a Bot's main conversation stream:
// Displays target host OS icon, project, agent/model, branch, external source pill (TG/Feishu/GH/Routine),
// external reply delivery status, live status, retry/cancel, open session, and detach-to-normal-session.

import { memo, useEffect, useState } from 'react'
import {
  ArrowRight01Icon,
  ComputerIcon,
  Copy01Icon,
  GitBranchIcon,
  LaptopIcon,
  PlayIcon,
  StopIcon,
  Tick02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { CopyWorkSessionDialog } from '@renderer/features/bots/copy-work-session-dialog'
import { SourceKindBadge } from '@renderer/features/bots/source-kind-badge'
import {
  botHost,
  errorMessage,
  hostOfSessionKey,
  resolveRecordTargetHost,
  sessionKeyForHost,
} from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useNamesHosts } from '@renderer/stores/window-host'
import { openSession } from '@renderer/stores/view'
import { useRequestWorker, type RequestWorkerRef } from '@renderer/features/bots/request-worker'
import { useEntry, useEntryAnimation } from '../use-thread'
import { RequestStatusBadge } from './bot-job'
import './bot-cards.css'

/** Stands in while the card's entry is not there. */
const NO_WORK: RequestWorkerRef = { agentId: 'claude-code', sessionId: null }

export const BotDispatchEntry = memo(function BotDispatchEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation('bots')
  const entry = useEntry(sessionId, entryId, 'bot_dispatch')
  const animation = useEntryAnimation(sessionId, entryId)
  const retryPending = useBotsStore((s) => s.retryPending)
  const cancelRequest = useBotsStore((s) => s.cancelRequest)
  const bot = useBotsStore((s) => (entry ? s.byId[entry.botId] : undefined))
  const liveRequest = useBotsStore((s) => (entry ? s.requestsById[entry.requestId] : undefined))
  const botHome =
    useBotsStore((s) => (entry ? (s.homes[entry.botId] ?? null) : null)) ??
    (entry ? botHost(entry.botId) : null)
  const targetHostName = useResolvedHostLabel(entry?.targetHostId, entry?.targetHostName, botHome)
  const namesHosts = useNamesHosts()
  const originHost = botHome ?? hostOfSessionKey(sessionId)
  const workHostId = entry ? resolveRecordTargetHost(originHost, entry.targetHostId) : null
  const workSessionId = sessionKeyForHost(entry?.sessionId, workHostId)
  const workSummary = useSessionsStore((s) => (workSessionId ? s.byId[workSessionId] : undefined))
  const worker = useRequestWorker(
    entry ? { ...entry, sessionId: workSessionId } : NO_WORK,
    workHostId,
  )
  const [busy, setBusy] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)

  useEffect(() => {
    if (!workSessionId || workSummary) return
    void hydrateSessionSummary(workSessionId, workHostId)
  }, [workSessionId, workSummary, workHostId])

  if (!entry) return null
  const showHost = namesHosts || entry.targetHostId !== null
  const botName = bot?.name ?? t('work.botFallback')
  const canRetry =
    entry.status === 'waiting_host' ||
    entry.status === 'failed' ||
    entry.status === 'approval_timeout'
  const canStop =
    entry.status === 'waiting_host' ||
    entry.status === 'approval_timeout' ||
    entry.status === 'queued' ||
    entry.status === 'running' ||
    entry.status === 'waiting_user'
  const hasBody =
    entry.status === 'waiting_host' ||
    Boolean(entry.error) ||
    Boolean(entry.summary) ||
    Boolean(entry.repliedAt)
  const hasActions = Boolean(entry.sessionId) || canRetry || canStop

  const handleRetry = async () => {
    setBusy(true)
    try {
      await retryPending(entry.requestId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const handleCancel = async () => {
    setBusy(true)
    try {
      await cancelRequest(entry.requestId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-entry-id={entry.id}
      data-attn={entry.status === 'waiting_user' ? '' : undefined}
      className={cn('ks-botcard', animation)}
    >
      <div className="ks-botrow">
        <span className="ks-botrow__mk">
          <AgentMark agent={worker.agentId} size={16} hostId={workHostId} />
        </span>
        <div className="ks-botrow__main">
          <span className="ks-botrow__title">{entry.title}</span>
          <span className="ks-botrow__meta">
            <SourceKindBadge kind={entry.sourceKind} label={entry.sourceLabel ?? undefined} />
            {showHost && (
              <>
                <span className="ks-botrow__shrink inline-flex items-center gap-1">
                  {entry.targetHostId === null ? (
                    <Glyph
                      icon={entry.targetPlatform === 'darwin' ? LaptopIcon : ComputerIcon}
                      size={12}
                    />
                  ) : (
                    <HostIcon platform={entry.targetPlatform} className="size-3" />
                  )}
                  <span className="truncate">{targetHostName}</span>
                </span>
                <span className="ks-botsep">/</span>
              </>
            )}
            <span className="ks-botrow__shrink">{entry.projectName}</span>
            <span className="ks-botsep">·</span>
            <span className="ks-botrow__shrink">
              {[agentName(worker.agentId, workHostId), worker.model, worker.effort]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {entry.branch && (
              <>
                <span className="ks-botsep">·</span>
                <span className="ks-botchip" title={entry.branch}>
                  <Glyph icon={GitBranchIcon} size={11} />
                  <span className="truncate">{entry.branch}</span>
                </span>
              </>
            )}
            {entry.sourceLabel && entry.sourceKind !== 'channel' && (
              <>
                <span className="ks-botsep">·</span>
                <span className="ks-botrow__shrink">{entry.sourceLabel}</span>
              </>
            )}
          </span>
        </div>
        <span className="ks-botrow__end">
          <RequestStatusBadge status={entry.status} continuesAt={liveRequest?.continuesAt} />
        </span>
      </div>

      {hasBody && (
        <div className="ks-botcard__body">
          {entry.status === 'waiting_host' && (
            <div className="ks-botcard__alert" data-tone="warning">
              <Glyph icon={WifiDisconnected01Icon} size={13} />
              <span>{t('work.offlineSavedNote')}</span>
            </div>
          )}

          {entry.error && (
            <p className="ks-botcard__alert" data-tone="danger">
              {entry.error}
            </p>
          )}

          {entry.summary && entry.status !== 'waiting_host' && (
            <p className="ks-botcard__summary">{entry.summary}</p>
          )}

          {entry.repliedAt && (
            <div className="ks-botdl__note">
              <Glyph icon={Tick02Icon} size={13} />
              <span>{t('work.repliedExternal')}</span>
            </div>
          )}
        </div>
      )}

      {hasActions && (
        <div className="ks-botdl__acts">
          {workSessionId && (
            <Button
              type="button"
              variant={entry.status === 'waiting_user' ? 'default' : 'outline'}
              size="dialog"
              onClick={() =>
                openSession(
                  workSessionId,
                  workSummary?.projectPath ?? onHost(workHostId, hostPath(entry.projectPath)),
                )
              }
            >
              {t('work.openSession')}
              <Glyph icon={ArrowRight01Icon} size={12} />
            </Button>
          )}
          {workSessionId && (
            <Button
              type="button"
              variant="ghost"
              size="dialog"
              disabled={busy}
              onClick={() => setCopyOpen(true)}
            >
              <Glyph icon={Copy01Icon} size={13} />
              {t('work.copyAsMySession')}
            </Button>
          )}
          {(entry.status === 'waiting_host' || entry.status === 'failed') && (
            <Button
              type="button"
              variant="default"
              size="dialog"
              disabled={busy}
              onClick={() => void handleRetry()}
            >
              <Glyph icon={PlayIcon} size={13} />
              {t('work.dispatchNow')}
            </Button>
          )}
          {entry.status === 'approval_timeout' && (
            <Button
              type="button"
              variant="default"
              size="dialog"
              disabled={busy}
              onClick={() => void handleRetry()}
            >
              <Glyph icon={PlayIcon} size={13} />
              {t('tasks.restart')}
            </Button>
          )}
          {canStop && (
            <>
              <span className="grow" />
              <Button
                type="button"
                variant="destructive-tint"
                size="dialog"
                disabled={busy}
                onClick={() => void handleCancel()}
              >
                <Glyph icon={StopIcon} size={13} />
                {t('work.stop')}
              </Button>
            </>
          )}
        </div>
      )}

      {workSessionId && (
        <CopyWorkSessionDialog
          open={copyOpen}
          onOpenChange={setCopyOpen}
          sessionId={workSessionId}
          botId={entry.botId}
          botName={botName}
          projectName={entry.projectName}
        />
      )}
    </div>
  )
})

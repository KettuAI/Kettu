// Dispatch Card rendered inside a Bot's main conversation stream:
// Displays target host OS icon, project, agent/model, branch, external source pill (TG/Feishu/GH/Routine),
// external reply delivery status, live status, retry/cancel, open session, and detach-to-normal-session.

import { memo, useEffect, useState } from 'react'
import { resolveSessionEffectiveEffortLabel } from '@shared/effort'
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
import { botHost, errorMessage } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useNamesHosts } from '@renderer/stores/window-host'
import { openSession } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'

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
  const botHome =
    useBotsStore((s) => (entry ? (s.homes[entry.botId] ?? null) : null)) ??
    (entry ? botHost(entry.botId) : null)
  const targetHostName = useResolvedHostLabel(entry?.targetHostId, entry?.targetHostName, botHome)
  const namesHosts = useNamesHosts()
  const workSessionId = entry?.sessionId ?? null
  const workHostId = entry ? (entry.targetHostId ?? botHome) : null
  const workSummary = useSessionsStore((s) => (workSessionId ? s.byId[workSessionId] : undefined))
  const workConfig = useThreadsStore((s) =>
    workSessionId ? s.replicas[workSessionId]?.state?.session.config : undefined,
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
  const effectiveEffort = resolveSessionEffectiveEffortLabel({
    summaryEffort: workSummary?.effort,
    config: workConfig,
  })

  const badgeTone =
    entry.status === 'waiting_user'
      ? 'bg-(--attention-dot)/15 text-(--attention)'
      : entry.status === 'running'
        ? 'bg-(--info-tint) text-(--info)'
        : entry.status === 'waiting_host' || entry.status === 'approval_timeout'
          ? 'bg-(--warning-tint) text-(--warning)'
          : entry.status === 'delivered'
            ? 'bg-(--success-tint) text-(--success)'
            : entry.status === 'failed'
              ? 'bg-(--danger-tint) text-(--danger)'
              : 'bg-(--bg-subtle) text-tertiary'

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
      className={cn(
        'my-1.5 flex flex-col gap-2 rounded-xl border bg-(--bg-surface) p-3 shadow-(--elevation-card)',
        entry.status === 'waiting_user'
          ? 'border-(--attention-dot)/50'
          : entry.status === 'waiting_host'
            ? 'border-(--warning)/40'
            : 'border-(--border-default)',
        animation,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
            <SourceKindBadge kind={entry.sourceKind} label={entry.sourceLabel ?? undefined} />
            {showHost && (
              <>
                <span className="inline-flex items-center gap-1 font-medium text-secondary">
                  {entry.targetHostId === null ? (
                    <Glyph
                      icon={entry.targetPlatform === 'darwin' ? LaptopIcon : ComputerIcon}
                      size={12}
                    />
                  ) : (
                    <HostIcon platform={entry.targetPlatform} className="size-3" />
                  )}
                  {targetHostName}
                </span>
                <span>/</span>
              </>
            )}
            <span className="font-medium text-primary">{entry.projectName}</span>
            <span>·</span>
            <span className="inline-flex items-center gap-1">
              <AgentMark agent={entry.agentId} size={12} hostId={entry.targetHostId} />
              <span>
                {agentName(entry.agentId, entry.targetHostId)}
                {entry.model ? ` · ${entry.model}` : ''}
                {effectiveEffort ? ` · ${effectiveEffort}` : ''}
              </span>
            </span>
            {entry.branch && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-0.5 font-mono">
                  <Glyph icon={GitBranchIcon} size={11} />
                  {entry.branch}
                </span>
              </>
            )}
            {entry.sourceLabel && (
              <>
                <span>·</span>
                <span className="truncate text-tertiary">{entry.sourceLabel}</span>
              </>
            )}
          </div>
          <p className="text-small font-medium text-primary">{entry.title}</p>
        </div>

        <span
          className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium', badgeTone)}
        >
          {t(`requestStatus.${entry.status}`)}
        </span>
      </div>

      {entry.status === 'waiting_host' && (
        <div className="flex items-center gap-1.5 rounded-lg bg-(--warning-tint) px-2.5 py-1.5 text-caption text-(--warning)">
          <Glyph icon={WifiDisconnected01Icon} size={13} className="shrink-0" />
          <span>{t('work.offlineSavedNote')}</span>
        </div>
      )}

      {entry.error && (
        <p className="rounded-lg bg-(--danger-tint) px-2.5 py-1.5 text-caption text-danger">
          {entry.error}
        </p>
      )}

      {entry.summary && entry.status !== 'waiting_host' && (
        <p className="line-clamp-3 text-caption leading-relaxed text-secondary">{entry.summary}</p>
      )}

      {entry.repliedAt && (
        <div className="inline-flex items-center gap-1 text-[11px] text-(--success)">
          <Glyph icon={Tick02Icon} size={11} />
          <span>{t('work.repliedExternal')}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {entry.sessionId && (
          <Button
            type="button"
            variant={entry.status === 'waiting_user' ? 'default' : 'outline'}
            size="xs"
            onClick={() =>
              openSession(entry.sessionId!, onHost(entry.targetHostId, entry.projectPath))
            }
          >
            {t('work.openSession')}
            <Glyph icon={ArrowRight01Icon} size={12} />
          </Button>
        )}
        {entry.sessionId && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() => setCopyOpen(true)}
          >
            <Glyph icon={Copy01Icon} size={12} />
            {t('work.copyAsMySession')}
          </Button>
        )}
        {(entry.status === 'waiting_host' || entry.status === 'failed') && (
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={busy}
            onClick={() => void handleRetry()}
          >
            <Glyph icon={PlayIcon} size={12} />
            {t('work.dispatchNow')}
          </Button>
        )}
        {entry.status === 'approval_timeout' && (
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={busy}
            onClick={() => void handleRetry()}
          >
            <Glyph icon={PlayIcon} size={12} />
            {t('tasks.restart')}
          </Button>
        )}
        {(entry.status === 'waiting_host' ||
          entry.status === 'approval_timeout' ||
          entry.status === 'queued' ||
          entry.status === 'running' ||
          entry.status === 'waiting_user') && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() => void handleCancel()}
          >
            <Glyph icon={StopIcon} size={12} />
            {t('work.stop')}
          </Button>
        )}
      </div>
      {entry.sessionId && (
        <CopyWorkSessionDialog
          open={copyOpen}
          onOpenChange={setCopyOpen}
          sessionId={entry.sessionId}
          botId={entry.botId}
          botName={botName}
          projectName={entry.projectName}
        />
      )}
    </div>
  )
})

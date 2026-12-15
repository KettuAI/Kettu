import { useState } from 'react'
import { BubbleChatIcon, Copy01Icon, FolderOpenIcon, StopIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { SessionSummary } from '@shared/agent-host'
import {
  botRequestChatSession,
  isWorkingSessionStatus,
  type BotAvatar as BotAvatarSpec,
} from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { CopyWorkSessionDialog } from '@renderer/features/bots/copy-work-session-dialog'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { revealBotRequest } from '@renderer/features/bots/reveal-request'
import { botWorkExecutionLevel, findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { basename } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { sessionTitle } from '@renderer/stores/sessions'
import { addDraftQuote, quoteToken } from './composer/draft-quotes'
import { botDraftId, flushDraft, readDraft, writeDraft } from './composer/drafts'
import { TurnDots } from './turn-dots'
import { useSessionView } from './use-thread'

/**
 * Replaces the composer inside a Bot-owned work session: the session is watch-only to the user
 * (separate from the Bot's own execution permission level), who can stop it while it runs,
 * message the owning Bot about it, or copy it as their own session.
 */
export function BotWorkBar({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('bots')
  const botRef = summary.bot
  const knownBot = useBotsStore((s) => (botRef ? s.byId[botRef.botId] : undefined))
  const request = useBotsStore((s) => findBotWorkRequest(s.requestsById, summary))
  const canShowInProject = useProjectsStore((s) =>
    Boolean(!summary.scratch && findProjectForSession(s.projects, summary)),
  )
  const session = useSessionView(summary.id)
  const [stopping, setStopping] = useState(false)
  const [promoting, setPromoting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)

  const botId = knownBot?.id ?? botRef?.botId ?? null
  const botName = knownBot?.name ?? botRef?.botName ?? t('work.botFallback')
  const avatar: BotAvatarSpec = knownBot?.avatar ?? {
    kind: 'monogram',
    text: [...(botName.trim() || 'B')][0]!,
    palette: 'fox',
  }
  const running = isWorkingSessionStatus(summary.status)
  const awaitingPermission = summary.status === 'awaiting_permission'
  const projectName = summary.scratch ? null : basename(summary.projectPath)
  const executionLevel = botWorkExecutionLevel(summary.agentId, request, session?.config)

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

  const showInProject = async () => {
    setPromoting(true)
    setError(null)
    try {
      await host('sessions.setBotWorkVisibility', {
        sessionId: summary.id,
        visibility: 'project',
      })
      toast(t('work.movedToProject'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPromoting(false)
    }
  }

  const reviewApproval = () => {
    if (!botId) return
    const latestRequest = findBotWorkRequest(useBotsStore.getState().requestsById, summary)
    const targetSessionId =
      latestRequest?.escalatedSessionId ??
      (knownBot
        ? latestRequest
          ? botRequestChatSession(knownBot, latestRequest)
          : knownBot.mainSessionId
        : null)
    const entryId = latestRequest?.escalatedEntryId ?? null
    if (targetSessionId && latestRequest && !entryId) {
      void revealBotRequest(targetSessionId, latestRequest)
    }
    openBotChat(botId, targetSessionId, entryId)
  }

  const tellBot = () => {
    if (!botId) return
    // The chat that handed this work out hears about it; the main chat when that one is gone.
    const latestRequest = findBotWorkRequest(useBotsStore.getState().requestsById, summary)
    const chatSessionId = knownBot
      ? latestRequest
        ? botRequestChatSession(knownBot, latestRequest)
        : knownBot.mainSessionId
      : null
    const draftKey = chatSessionId ?? botDraftId(botId)
    const title = sessionTitle(summary)
    const quoteText = projectName ? `${title} (${projectName})` : title
    const existing = readDraft(draftKey)
    const quote = addDraftQuote(draftKey, existing, { text: quoteText })
    if (quote) {
      const token = quoteToken(quote.id)
      const next = existing.trim() ? `${token} ${existing}` : `${token} `
      writeDraft(draftKey, next)
      flushDraft(draftKey)
    }
    openBotChat(botId, chatSessionId)
    emitAppEvent({ kind: 'draft-written', draft: draftKey, focus: true })
  }

  return (
    <div className="flex flex-col">
      <div
        className="ks-bar rounded-[11px] border border-(--border-subtle) shadow-none"
        data-running={running ? '' : undefined}
        data-awaiting-permission={awaitingPermission ? '' : undefined}
      >
        <BotAvatar
          avatar={avatar}
          name={botName}
          botId={botId ?? undefined}
          size={20}
          className="shrink-0 rounded-[5px]"
        />
        {awaitingPermission && <span className="ks-status__attn" aria-hidden />}
        <p className="min-w-0 flex-1 truncate" title={t('work.barWatchOnlyHint', { bot: botName })}>
          <Trans
            t={t}
            i18nKey={
              awaitingPermission ? 'work.barWaiting' : running ? 'work.barRunning' : 'work.barRan'
            }
            values={{ bot: botName }}
            components={{
              b: <b />,
              span: <span className="text-tertiary" />,
            }}
          />
        </p>
        {executionLevel && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
                    executionLevel === 'full'
                      ? 'border-(--tone-red-edge) bg-(--danger-tint) text-danger'
                      : 'border-(--border-subtle) bg-(--bg-subtle) text-secondary',
                  )}
                  data-level={executionLevel}
                />
              }
            >
              {t(running ? 'work.barLevel' : 'work.barLevelPast', {
                level: t(`grants.levels.${executionLevel}`),
              })}
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-xs">
              {t('work.barWatchOnlyHint', { bot: botName })}
            </TooltipContent>
          </Tooltip>
        )}
        {awaitingPermission && botId && (
          <Button variant="default" className="ks-btn ks-btn--primary" onClick={reviewApproval}>
            {t('work.goToApproval')}
          </Button>
        )}
        {running && (
          <Button
            variant="destructive-tint"
            className="ks-btn ks-btn--stop"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? (
              <TurnDots phase="working" className="size-3.5" />
            ) : (
              <HugeiconsIcon
                icon={StopIcon}
                strokeWidth={1.9}
                aria-hidden
                data-icon="inline-start"
                className="size-3.5"
              />
            )}
            {t('work.stop')}
          </Button>
        )}
        {canShowInProject && (
          <Button
            variant="outline"
            className="ks-btn"
            disabled={promoting}
            onClick={() => void showInProject()}
          >
            <HugeiconsIcon
              icon={FolderOpenIcon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
              className="size-3.5"
            />
            {t('work.showInProject')}
          </Button>
        )}
        {botId && (
          <Button variant="outline" className="ks-btn" onClick={tellBot}>
            <HugeiconsIcon
              icon={BubbleChatIcon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
              className="size-3.5"
            />
            {t('work.tellBot', { bot: botName })}
          </Button>
        )}
        <Button variant="outline" className="ks-btn" onClick={() => setCopyOpen(true)}>
          <HugeiconsIcon
            icon={Copy01Icon}
            strokeWidth={1.9}
            aria-hidden
            data-icon="inline-start"
            className="size-3.5"
          />
          {t('work.copyAsMySession')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="animate-in truncate px-2 pt-1 text-xs text-danger fade-in">
          {error}
        </p>
      )}
      <CopyWorkSessionDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        sessionId={summary.id}
        botId={botId}
        botName={botName}
        projectName={projectName}
      />
    </div>
  )
}

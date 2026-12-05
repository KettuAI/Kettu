import { useState } from 'react'
import { BubbleChatIcon, Copy01Icon, StopIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  botRequestChatSession,
  isWorkingSessionStatus,
  type BotAvatar as BotAvatarSpec,
} from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { CopyWorkSessionDialog } from '@renderer/features/bots/copy-work-session-dialog'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { basename } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { sessionTitle } from '@renderer/stores/sessions'
import { addDraftQuote, quoteToken } from './composer/draft-quotes'
import { botDraftId, flushDraft, readDraft, writeDraft } from './composer/drafts'
import { TurnDots } from './turn-dots'

/**
 * Replaces the composer inside a Bot-owned work session: the session is read-only to the user,
 * who can stop it while it runs, message the owning Bot about it, or copy it as their own session.
 */
export function BotWorkBar({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('bots')
  const botRef = summary.bot
  const knownBot = useBotsStore((s) => (botRef ? s.byId[botRef.botId] : undefined))
  const [stopping, setStopping] = useState(false)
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
  const projectName = summary.scratch ? null : basename(summary.projectPath)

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

  const tellBot = () => {
    if (!botId) return
    // The chat that handed this work out hears about it; the main chat when that one is gone.
    const request = Object.values(useBotsStore.getState().requestsById).find(
      (item) => item.sessionId === summary.id,
    )
    const chatSessionId = knownBot
      ? request
        ? botRequestChatSession(knownBot, request)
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
      >
        <BotAvatar
          avatar={avatar}
          name={botName}
          botId={botId ?? undefined}
          size={20}
          className="shrink-0 rounded-[5px]"
        />
        <p className="min-w-0 flex-1 truncate">
          <Trans
            t={t}
            i18nKey={running ? 'work.barRunning' : 'work.barRan'}
            values={{ bot: botName }}
            components={{
              b: <b />,
              span: <span className="text-tertiary" />,
            }}
          />
        </p>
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

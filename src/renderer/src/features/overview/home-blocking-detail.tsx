// Middle-column reading & response components for blocking items (`Needs you`) and safe-permission
// batch responses, harmonized with the affectUI centered reading column while preserving Kettu's
// real interactive thread cards and protected permission surfaces.

import { useEffect, useState, type RefObject } from 'react'
import { Cancel01Icon, ComputerIcon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { Entry } from '@renderer/features/session/entries/entry'
import { WorkflowSuggestionCard } from '@renderer/features/session/entries/suggestion-card'
import { basename } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import {
  focusSession,
  registerLiveViewer,
  reloadSession,
  useThreadsStore,
} from '@renderer/stores/threads'
import { openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { HomeFacts } from './home-agent-message'
import { blockingFactsOf } from './home-helpers'
import {
  lastAgentMessageBefore,
  type InboxEntryItem,
  type InboxRequestItem,
  type InboxSuggestionItem,
  type InboxTaskItem,
  type SettledOutcome,
} from './inbox-model'
import { useRowFacts } from './use-row-facts'

export interface AnsweredHold {
  key: string
  item: InboxEntryItem | InboxSuggestionItem | null
  index: number
  sessionIds: string[]
  outcome: SettledOutcome
  batchCount?: number
  nextKey: string | null
  startedAt: number
}

function buttonActionHint(target: EventTarget | null): 'allowed' | 'denied' | undefined {
  const btn = (target as HTMLElement | null)?.closest('button')
  if (!btn) return undefined
  if (btn.matches('.ui-prc__btn--deny, .ui-apc__btn--deny')) return 'denied'
  if (btn.matches('.ui-prc__btn--primary, .ui-apc__btn--primary')) return 'allowed'
  return undefined
}

/** Interactive body for a blocking thread entry (`sessions.requests`). */
export function HomeBlockingEntryBody({
  item,
  replyRef,
  onMarkActed,
  onLater,
  onEnlarge,
}: {
  item: InboxEntryItem
  replyRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  onMarkActed: (hint?: 'allowed' | 'denied') => void
  onLater: () => void
  onEnlarge?: () => void
}) {
  const { t } = useTranslation('overview')
  const hostName = useHostName()
  const replica = useThreadsStore((s) => s.replicas[item.sessionId])
  const workReplica = useThreadsStore((s) =>
    item.entry.kind === 'bot_work_request' ? s.replicas[item.entry.workSessionId] : undefined,
  )
  const liveEntry = replica?.state?.byId[item.entryId]
  const [replyText, setReplyText] = useState('')
  const [sendingReply, setSendingReply] = useState(false)

  const workSessionId = item.entry.kind === 'bot_work_request' ? item.entry.workSessionId : null
  useEffect(() => {
    void focusSession(item.sessionId)
    const stops = [registerLiveViewer(item.sessionId)]
    if (workSessionId) {
      void focusSession(workSessionId)
      stops.push(registerLiveViewer(workSessionId))
    }
    return () => {
      for (const stop of stops) stop()
    }
  }, [item.sessionId, workSessionId])

  const agentDisplay = agentName(item.agentId, item.agentHostId)
  const isDecision = item.entry.kind === 'decision'
  const decisionEntry =
    isDecision && liveEntry?.kind === 'decision'
      ? liveEntry
      : item.entry.kind === 'decision'
        ? item.entry
        : null
  const lastMessage = item.showLastMessage
    ? (lastAgentMessageBefore(replica?.state, item.entryId) ??
      (item.entry.kind === 'bot_work_request'
        ? lastAgentMessageBefore(workReplica?.state, item.entryId)
        : null))
    : null

  const remoteHostName = item.hostId !== null ? hostName(item.hostId) : null
  const facts =
    item.requestKind === 'permission'
      ? blockingFactsOf(item, remoteHostName, {
          command: t('home.facts.command'),
          directory: t('home.facts.directory'),
          target: t('home.facts.target'),
          host: t('home.facts.host'),
        })
      : []

  const sendReplyNote = async () => {
    const trimmed = replyText.trim()
    if (!trimmed || sendingReply) return
    setSendingReply(true)
    try {
      await host('sessions.prompt', {
        sessionId: item.sessionId,
        content: [{ type: 'text', text: trimmed }],
      })
      setReplyText('')
      toast(t('home.replySentToast'))
    } catch (caught) {
      toast(errorMessage(caught))
    } finally {
      setSendingReply(false)
    }
  }

  return (
    <>
      {lastMessage && (
        <div className="k-home-said">
          <span className="k-home-said__label">{t('inbox.itJustSaid')}</span>
          <p dir="auto">{lastMessage}</p>
        </div>
      )}

      {facts.length > 0 && (
        <div className="k-home-answer k-home-answer--compact">
          <HomeFacts facts={facts} />
        </div>
      )}

      <div
        className="ks-thread k-home-card-host"
        data-inbox-card-host=""
        data-risk={item.risk ?? undefined}
        onClickCapture={(event) => {
          const btn = (event.target as HTMLElement | null)?.closest('button')
          if (!btn) return
          if (isDecision && !btn.closest('.ks-dec__actions')) return
          onMarkActed(buttonActionHint(event.target))
        }}
        onKeyDownCapture={(event) => {
          if (isDecision) {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') onMarkActed()
            return
          }
          if (event.key === 'Escape') onMarkActed('denied')
          else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) onMarkActed('allowed')
        }}
      >
        {decisionEntry ? (
          <DecisionFullCard
            sessionId={item.sessionId}
            entry={decisionEntry}
            agentName={agentDisplay}
            embedded
            hideHeaderStatus
            onEnlarge={onEnlarge}
          />
        ) : liveEntry ? (
          <Entry
            sessionId={item.sessionId}
            entryId={item.entryId}
            projectPath={item.summary.projectPath}
            agentName={agentDisplay}
          />
        ) : replica?.status === 'error' ? (
          <div className="k-home-card-fallback" role="alert">
            <p>{replica.error || t('inbox.loadFailed')}</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void reloadSession(item.sessionId)}
            >
              {t('inbox.retry')}
            </Button>
          </div>
        ) : (
          <div
            className="k-home-card-skeleton"
            aria-busy="true"
            aria-label={t('inbox.loadingCard')}
          >
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="ml-auto h-7 w-40" />
          </div>
        )}
      </div>

      {item.requestKind === 'permission' && item.risk === 'destructive' && (
        <p className="k-home-destructive-hint">{t('inbox.destructiveHint')}</p>
      )}

      <div className="k-home-foot">
        <input
          ref={replyRef as RefObject<HTMLInputElement | null>}
          className="k-home-reply"
          type="text"
          value={replyText}
          placeholder={t('home.placeholder.reply')}
          aria-label={t('home.placeholder.reply')}
          aria-keyshortcuts="R"
          dir="auto"
          disabled={sendingReply}
          onChange={(e) => setReplyText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.shiftKey && replyText.trim()) {
              e.preventDefault()
              e.stopPropagation()
              void sendReplyNote()
            }
          }}
        />
        <div className="k-home-actions">
          <button
            type="button"
            className="k-home-btn k-home-btn--quiet"
            aria-keyshortcuts="L"
            onClick={onLater}
          >
            <span>{t('home.actions.later')}</span>
          </button>
          {replyText.trim().length > 0 && (
            <button
              type="button"
              className="k-home-btn k-home-btn--send"
              disabled={sendingReply}
              onClick={() => void sendReplyNote()}
            >
              <span>{t('home.actions.send')}</span>
            </button>
          )}
        </div>
      </div>
    </>
  )
}

/** Interactive body for a blocking workflow suggestion (`workflows.suggestion`). */
export function HomeBlockingSuggestionBody({
  item,
  onMarkActed,
  onLater,
}: {
  item: InboxSuggestionItem
  onMarkActed: (hint?: 'allowed' | 'denied') => void
  onLater: () => void
}) {
  const { t } = useTranslation('overview')
  const live = useSuggestionsStore((s) => s.byId[item.suggestion.id] ?? item.suggestion)
  const agentDisplay = agentName(item.agentId, item.agentHostId)

  return (
    <>
      <div
        className="ks-thread k-home-card-host"
        data-inbox-card-host=""
        onClickCapture={(event) => {
          if ((event.target as HTMLElement | null)?.closest('button')) {
            onMarkActed(buttonActionHint(event.target))
          }
        }}
      >
        <WorkflowSuggestionCard card={live} hostId={item.hostId} agent={agentDisplay} />
      </div>
      <div className="k-home-foot">
        <div className="k-home-actions">
          <button
            type="button"
            className="k-home-btn k-home-btn--quiet"
            aria-keyshortcuts="L"
            onClick={onLater}
          >
            <span>{t('home.actions.later')}</span>
          </button>
        </div>
      </div>
    </>
  )
}

/** Body for a blocking workflow task waiting directly on a person/review step. */
export function HomeBlockingTaskBody({
  item,
  onLater,
}: {
  item: InboxTaskItem
  onLater: () => void
}) {
  const { t } = useTranslation('overview')
  const facts = useRowFacts(item.row)

  return (
    <>
      <p className="k-home-context" dir="auto">
        {facts.now}
      </p>
      <div className="k-home-foot">
        <div className="k-home-actions">
          <button
            type="button"
            className="k-home-btn k-home-btn--quiet"
            aria-keyshortcuts="L"
            onClick={onLater}
          >
            <span>{t('home.actions.later')}</span>
          </button>
          <button
            type="button"
            className="k-home-btn k-home-btn--send"
            onClick={() => openTask(item.task.id)}
          >
            <span>{t('detail.openTask')}</span>
          </button>
        </div>
      </div>
    </>
  )
}

/** Batch approval pane strictly for selected safe permissions (`Allow all once` / `Deny all`). */
export function HomeBatchDetail({
  picked,
  allBlocking,
  busy,
  error,
  onRemove,
  onClear,
  onRespond,
}: {
  picked: readonly InboxEntryItem[]
  allBlocking: readonly InboxRequestItem[]
  busy: boolean
  error: string | null
  onRemove: (key: string) => void
  onClear: () => void
  onRespond: (decision: 'allow' | 'deny') => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const hostName = useHostName()
  const destructive = allBlocking.find(
    (item) => item.requestKind === 'permission' && item.risk === 'destructive',
  )
  const hasSkipped = allBlocking.some((item) => !item.batchEligible)
  const shortcut = formatShortcut('Mod+Enter')

  return (
    <article className="k-home-col" aria-label={t('inbox.batch.title', { count: picked.length })}>
      <p className="k-home-meta">
        <span className="k-home-badge" data-tone="wait">
          {t('inbox.batch.label')}
        </span>
      </p>
      <h2 className="k-home-q">{t('inbox.batch.title', { count: picked.length })}</h2>
      <p className="k-home-context">{t('inbox.batch.why')}</p>

      <div className="k-home-answer">
        <div className="k-home-batch">
          {picked.map((item) => {
            const project = item.summary.scratch
              ? ts('project.noProject')
              : basename(hostPath(item.projectPath))
            const remoteHost = item.hostId !== null ? hostName(item.hostId) : null
            return (
              <div key={item.key} className="k-home-batch__row">
                <AgentMark agent={item.agentId} size={14} hostId={item.agentHostId} />
                <span className="k-home-batch__text">
                  <code>{item.title}</code>
                  <small>
                    <span>
                      {item.subtitleSession}
                      {project ? `${t('separator')}${project}` : ''}
                    </span>
                    {remoteHost && (
                      <span className="k-home-host-pill">
                        <Icon icon={ComputerIcon} size={10} />
                        <span>{remoteHost}</span>
                      </span>
                    )}
                  </small>
                </span>
                <button
                  type="button"
                  className="k-home-batch__x"
                  title={t('inbox.batch.remove')}
                  aria-label={t('inbox.batch.remove')}
                  disabled={busy}
                  onClick={() => onRemove(item.key)}
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </div>
            )
          })}
        </div>

        {hasSkipped && (
          <p className="k-home-skip">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>
              {destructive
                ? t('inbox.batch.skipDestructive', { command: destructive.title })
                : t('inbox.batch.skipOther')}
            </span>
          </p>
        )}

        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </div>

      <div className="k-home-foot">
        <button
          type="button"
          className="k-home-btn k-home-btn--quiet"
          disabled={busy}
          onClick={onClear}
        >
          <span>{t('inbox.batch.clearSelection')}</span>
        </button>
        <div className="k-home-actions">
          <button
            type="button"
            className="k-home-btn"
            disabled={busy}
            onClick={() => onRespond('deny')}
          >
            <span>{t('inbox.batch.denyAll')}</span>
          </button>
          <button
            type="button"
            className="k-home-btn k-home-btn--send"
            disabled={busy}
            onClick={() => onRespond('allow')}
          >
            <span className="k-home-btn-inline">
              {t('inbox.batch.allowAllOnce')}
              <kbd className="k-home-kbd">{shortcut}</kbd>
            </span>
          </button>
        </div>
      </div>
    </article>
  )
}

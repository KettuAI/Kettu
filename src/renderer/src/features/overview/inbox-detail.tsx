// Detail panes for the Overview Inbox: live thread card host, batch approval card, post-answer
// result banner with 1.2 s Undo, and fallback detail for ready/folded rows.

import { useEffect, useState } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  InformationCircleIcon,
  RotateLeft01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { decisionOptionHeading } from '@shared/decision'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Entry } from '@renderer/features/session/entries/entry'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { WorkflowSuggestionCard } from '@renderer/features/session/entries/suggestion-card'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { basename, shortAgo, shortDuration } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { focusSession, reloadSession, useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  lastAgentMessageBefore,
  liveActivityOf,
  type InboxEntryItem,
  type InboxRequestItem,
  type InboxSuggestionItem,
  type SettledOutcome,
} from './inbox-model'
import { doneOf, type OverviewRow } from './model'
import { OutputChip, RowMark, RowSourceBadge, RowSub, StepMark } from './parts'
import { openRequestSession } from './use-inbox-requests'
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

function RequestOriginBar({
  item,
  onOpen,
}: {
  item: InboxEntryItem | InboxSuggestionItem
  onOpen: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const hostName = useHostName()
  const now = useNow()
  const agentDisplay = agentName(item.agentId, item.agentHostId)
  const project = item.summary.scratch
    ? ts('project.noProject')
    : basename(hostPath(item.projectPath))
  const remoteHost = item.hostId !== null ? hostName(item.hostId) : null
  const waited = now - item.askedAt >= 60_000 ? shortAgo(item.askedAt, now) : ''

  return (
    <div className="k-ov-origin">
      <span className="k-ov-origin__who">
        <AgentMark agent={item.agentId} size={14} hostId={item.agentHostId} />
        <b>{agentDisplay}</b>
      </span>
      <span aria-hidden className="k-ov-origin__sep">
        ·
      </span>
      <span className="k-ov-origin__meta" title={item.subtitleSession}>
        {item.subtitleSession}
      </span>
      {project && (
        <>
          <span aria-hidden className="k-ov-origin__sep">
            ·
          </span>
          <span className="k-ov-origin__project" title={project}>
            {project}
          </span>
        </>
      )}
      {remoteHost && (
        <span className="k-ov-inbox-host" title={remoteHost}>
          <Icon icon={ComputerIcon} size={11} />
          <span>{remoteHost}</span>
        </span>
      )}
      <span aria-hidden className="k-ov-origin__sep">
        ·
      </span>
      <span className="k-ov-origin__wait">
        {waited ? t('inbox.waitingFor', { time: waited }) : t('inbox.justNow')}
      </span>
      <span className="k-ov-origin__gap" />
      <button type="button" className="k-ov-link" onClick={onOpen}>
        {t('detail.openSession')}
        <Icon icon={ArrowUpRight01Icon} size={12} />
      </button>
    </div>
  )
}

/** Detail pane rendering the real thread card for an entry waiting in `sessions.requests`. */
export function InboxEntryDetail({
  item,
  onMarkActed,
  onEnlarge,
}: {
  item: InboxEntryItem
  onMarkActed: (hint?: 'allowed' | 'denied') => void
  onEnlarge?: () => void
}) {
  const { t } = useTranslation('overview')
  const replica = useThreadsStore((s) => s.replicas[item.sessionId])
  const workReplica = useThreadsStore((s) =>
    item.entry.kind === 'bot_work_request' ? s.replicas[item.entry.workSessionId] : undefined,
  )
  const liveEntry = replica?.state?.byId[item.entryId]

  useEffect(() => {
    void focusSession(item.sessionId)
    if (item.entry.kind === 'bot_work_request') {
      void focusSession(item.entry.workSessionId)
    }
  }, [item.sessionId, item.entry])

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
  const kindLabel =
    item.requestKind === 'permission' && item.risk === 'destructive'
      ? t('inbox.rowKind.permissionDestructive')
      : item.requestKind === 'permission' && item.risk === 'risky'
        ? t('inbox.rowKind.permissionRisky')
        : t(`inbox.rowKind.${item.requestKind}`)

  return (
    <article className="ui-sg-card k-ov-detail k-ov-detail--inbox" aria-label={item.title}>
      <div className="k-ov-detail__body k-ov-detail__body--inbox">
        <RequestOriginBar item={item} onOpen={() => openRequestSession(item)} />
        <span
          className="k-ov-verdict"
          data-state="you"
          data-kind={item.requestKind}
          data-risk={item.risk ?? undefined}
        >
          <i />
          {kindLabel}
        </span>

        {lastMessage && (
          <div className="k-ov-said">
            <span className="k-ov-said__label">{t('inbox.itJustSaid')}</span>
            <p>{lastMessage}</p>
          </div>
        )}

        <div
          className="ks-thread k-ov-card-host"
          data-inbox-card-host=""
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
            else if (event.key === 'Enter') onMarkActed('allowed')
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
            <div className="k-ov-card-fallback" role="alert">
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
              className="k-ov-card-skeleton"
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
          <p className="k-ov-hint">{t('inbox.destructiveHint')}</p>
        )}
      </div>
    </article>
  )
}

/** Detail pane rendering the real thread WorkflowSuggestionCard for a waiting suggestion. */
export function InboxSuggestionDetail({
  item,
  onMarkActed,
}: {
  item: InboxSuggestionItem
  onMarkActed: (hint?: 'allowed' | 'denied') => void
}) {
  const { t } = useTranslation('overview')
  const live = useSuggestionsStore((s) => s.byId[item.suggestion.id] ?? item.suggestion)
  const agentDisplay = agentName(item.agentId, item.agentHostId)

  return (
    <article className="ui-sg-card k-ov-detail k-ov-detail--inbox" aria-label={item.title}>
      <div className="k-ov-detail__body k-ov-detail__body--inbox">
        <RequestOriginBar item={item} onOpen={() => openRequestSession(item)} />
        <span className="k-ov-verdict" data-state="you">
          <i />
          {t('inbox.rowKind.workflow')}
        </span>
        <div
          className="ks-thread k-ov-card-host"
          data-inbox-card-host=""
          onClickCapture={(event) => {
            if ((event.target as HTMLElement | null)?.closest('button')) {
              onMarkActed(buttonActionHint(event.target))
            }
          }}
          onKeyDownCapture={(event) => {
            if (event.key === 'Escape') onMarkActed('denied')
            else if (event.key === 'Enter') onMarkActed('allowed')
          }}
        >
          <WorkflowSuggestionCard card={live} hostId={item.hostId} agent={agentDisplay} />
        </div>
      </div>
    </article>
  )
}

/** Batch approval pane for multiple selected unflagged (`safe`) permissions. */
export function InboxBatchDetail({
  picked,
  allWaiting,
  busy,
  error,
  onRemove,
  onClear,
  onRespond,
}: {
  picked: readonly InboxEntryItem[]
  allWaiting: readonly InboxRequestItem[]
  busy: boolean
  error: string | null
  onRemove: (key: string) => void
  onClear: () => void
  onRespond: (decision: 'allow' | 'deny') => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const hostName = useHostName()
  const destructive = allWaiting.find(
    (item) => item.requestKind === 'permission' && item.risk === 'destructive',
  )
  const hasSkipped = allWaiting.some((item) => !item.batchEligible)
  const shortcut = formatShortcut('Mod+Enter')

  return (
    <article
      className="ui-sg-card k-ov-detail k-ov-detail--inbox"
      aria-label={t('inbox.batch.title', { count: picked.length })}
    >
      <div className="k-ov-detail__body k-ov-detail__body--inbox">
        <span className="k-ov-verdict" data-state="you">
          <i />
          {t('inbox.batch.label')}
        </span>
        <h2 className="k-ov-inbox-title">{t('inbox.batch.title', { count: picked.length })}</h2>
        <p className="k-ov-inbox-why">{t('inbox.batch.why')}</p>

        <div className="k-ov-batch">
          {picked.map((item) => {
            const project = item.summary.scratch
              ? ts('project.noProject')
              : basename(hostPath(item.projectPath))
            const remoteHost = item.hostId !== null ? hostName(item.hostId) : null
            return (
              <div key={item.key} className="k-ov-batch__row">
                <AgentMark agent={item.agentId} size={14} hostId={item.agentHostId} />
                <span className="k-ov-batch__text">
                  <code>{item.title}</code>
                  <small>
                    <span>
                      {item.subtitleSession}
                      {project ? `${t('separator')}${project}` : ''}
                    </span>
                    {remoteHost && (
                      <span className="k-ov-inbox-host">
                        <Icon icon={ComputerIcon} size={10} />
                        <span>{remoteHost}</span>
                      </span>
                    )}
                  </small>
                </span>
                <button
                  type="button"
                  className="k-ov-batch__x"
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
          <p className="k-ov-skip">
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

      <footer className="k-ov-batch__foot">
        <Button size="sm" variant="secondary" disabled={busy} onClick={onClear}>
          {t('inbox.batch.clearSelection')}
        </Button>
        <span className="k-ov-origin__gap" />
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => onRespond('deny')}>
          {t('inbox.batch.denyAll')}
        </Button>
        <Button size="sm" disabled={busy} loading={busy} onClick={() => onRespond('allow')}>
          <span className="k-ov-btn-inline">
            {t('inbox.batch.allowAllOnce')}
            <kbd className="k-ov-kbd">{shortcut}</kbd>
          </span>
        </Button>
      </footer>
    </article>
  )
}

/** 1.2 s post-answer result banner with Undo (`Cmd+Z`), live session activity, and next-item preview. */
export function InboxAnsweredDetail({
  hold,
  nextItem,
  onUndo,
  onSkipWait,
}: {
  hold: AnsweredHold
  nextItem: InboxRequestItem | null
  onUndo: () => Promise<void>
  onSkipWait: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('session')
  const [undoing, setUndoing] = useState(false)
  const firstSessionId = hold.sessionIds[0] ?? null
  const replica = useThreadsStore((s) => (firstSessionId ? s.replicas[firstSessionId] : undefined))
  const summary = useSessionsStore((s) => (firstSessionId ? s.byId[firstSessionId] : undefined))
  const activity =
    hold.item && replica?.state ? liveActivityOf(replica.state, hold.item.projectPath) : null
  const undoKey = formatShortcut('Mod+Z')

  const decisionHeadline = (() => {
    if (hold.item?.source !== 'entry' || hold.item.entry.kind !== 'decision') return null
    const live = replica?.state?.byId[hold.item.entryId]
    const entry = live?.kind === 'decision' ? live : hold.item.entry
    const ans = entry.answer
    if (!ans) return null
    if (ans.kind === 'pick') {
      const picked = entry.options.find((o) => o.id === ans.optionId)
      const label = picked
        ? decisionOptionHeading(picked, entry.options)
        : (ans.optionLabel ?? ans.optionId ?? '')
      return ts('decision.pickedSummary', { label })
    }
    if (ans.kind === 'revise') {
      return ans.note
        ? ts('decision.revisedSummary', { note: ans.note })
        : ts('decision.revisedSummaryBare')
    }
    return ts('decision.nonePickedSummary')
  })()

  const headline =
    decisionHeadline ??
    (hold.batchCount !== undefined
      ? hold.outcome.kind === 'denied'
        ? t('inbox.answered.batchDenied', { count: hold.batchCount })
        : t('inbox.answered.batchAllowed', { count: hold.batchCount })
      : hold.outcome.kind === 'denied'
        ? t('inbox.answered.denied')
        : hold.outcome.kind === 'allowed'
          ? t('inbox.answered.allowed')
          : t('inbox.answered.answered'))

  const subline =
    hold.batchCount !== undefined
      ? t('inbox.answered.batchSent', { count: hold.sessionIds.length })
      : hold.item
        ? t('inbox.answered.sentTo', {
            session: hold.item.subtitleSession,
            agent: agentName(hold.item.agentId, hold.item.agentHostId),
          })
        : ''

  const runUndo = async () => {
    if (undoing) return
    setUndoing(true)
    try {
      await onUndo()
    } finally {
      setUndoing(false)
    }
  }

  return (
    <article className="ui-sg-card k-ov-detail k-ov-detail--inbox" aria-live="polite">
      <div className="k-ov-detail__body k-ov-detail__body--inbox">
        {hold.item && (
          <>
            <RequestOriginBar item={hold.item} onOpen={() => openRequestSession(hold.item!)} />
            <h2 className="k-ov-inbox-title k-ov-inbox-title--done">{hold.item.title}</h2>
          </>
        )}

        <div className="k-ov-result" data-kind={hold.outcome.kind}>
          <span className="k-ov-result__icon">
            <Icon
              icon={hold.outcome.kind === 'denied' ? CancelCircleIcon : CheckmarkCircle02Icon}
              size={18}
            />
          </span>
          <span className="k-ov-result__text">
            <b>{headline}</b>
            {subline && <small>{subline}</small>}
          </span>
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon icon={RotateLeft01Icon} size={12} />}
            disabled={undoing}
            loading={undoing}
            onClick={() => void runUndo()}
          >
            <span className="k-ov-btn-inline">
              {t('inbox.answered.undo')}
              <kbd className="k-ov-kbd">{undoKey}</kbd>
            </span>
          </Button>
        </div>

        {(activity || summary?.status === 'running') && (
          <div className="k-ov-live">
            <TurnDots phase="working" className="size-3.5" />
            <span>{activity ?? t('now.working')}</span>
          </div>
        )}

        {nextItem && (
          <button type="button" className="k-ov-next" onClick={onSkipWait}>
            <span>{t('inbox.answered.next')}</span>
            {nextItem.source !== 'task' && (
              <AgentMark agent={nextItem.agentId} size={14} hostId={nextItem.agentHostId} />
            )}
            <b className={nextItem.monoTitle ? 'k-ov-mono' : undefined}>{nextItem.title}</b>
            <span className="k-ov-next__bar" aria-hidden>
              <i key={hold.startedAt} />
            </span>
          </button>
        )}

        <p className="k-ov-hint">{t('inbox.answered.hint', { key: undoKey })}</p>
      </div>
    </article>
  )
}

/** Detail pane for Ready to deliver, Tasks, and folded Running/Waiting/Stopped rows. */
export function OverviewRowDetail({ row }: { row: OverviewRow }) {
  const { t } = useTranslation('overview')
  const facts = useRowFacts(row)
  const kids =
    row.kind === 'session'
      ? row.node.children
      : row.kind === 'routine'
        ? (row.node?.children ?? [])
        : []
  return (
    <article className="ui-sg-card k-ov-detail" aria-label={facts.title}>
      <div className="k-ov-detail__body">
        <div className="k-ov-detail__tags">
          <span className="k-ov-verdict" data-state={row.state}>
            <i />
            {t(`states.${row.state}`)}
          </span>
          {facts.source && facts.sourceText && (
            <RowSourceBadge source={facts.source} text={facts.sourceText} />
          )}
        </div>
        <h2>
          <RowMark row={row} size={18} />
          {facts.title}
        </h2>
        <p className="k-ov-detail__sub">
          <RowSub facts={facts} inline />
        </p>
        <p className="k-ov-detail__now" data-state={row.state}>
          {row.state === 'waiting' ? (
            <>
              <BackgroundDots />
              <span>{facts.now}</span>
            </>
          ) : (
            facts.now
          )}
        </p>

        {facts.outputs.length > 0 && (
          <>
            <h3>{t('detail.outputs')}</h3>
            <div className="k-ov-takes">
              {facts.outputs.map((output) => (
                <OutputChip key={output.kind === 'pr' ? output.url : output.id} output={output}>
                  <small>
                    {t(output.kind === 'pr' ? 'detail.pullRequest' : 'detail.artifact')}
                  </small>
                </OutputChip>
              ))}
            </div>
          </>
        )}

        {facts.steps && (
          <>
            <h3>
              {t('columns.steps')} <span>{doneOf(facts.steps)}</span>
            </h3>
            <ol className="k-ov-list">
              {facts.steps.map((step) => (
                <li key={step.id} data-look={step.look}>
                  <StepMark look={step.look} />
                  <span>{step.name}</span>
                  <em>
                    {step.agentId && agentName(step.agentId, row.hostId)}
                    {step.startedAt !== null && step.endedAt !== null && (
                      <span>{shortDuration(step.endedAt - step.startedAt)}</span>
                    )}
                  </em>
                </li>
              ))}
            </ol>
          </>
        )}

        {kids.length > 0 && (
          <>
            <h3>
              {t('detail.subSessions')} <span>{kids.length}</span>
            </h3>
            <ol className="k-ov-list">
              {kids.map((kid) => (
                <li key={kid.summary.id} data-look="done">
                  <AgentMark agent={kid.summary.agentId} size={13} hostId={row.hostId} />
                  <button
                    type="button"
                    onClick={() => openSession(kid.summary.id, kid.summary.projectPath)}
                  >
                    {sessionTitle(kid.summary)}
                  </button>
                  <em>{agentName(kid.summary.agentId, row.hostId)}</em>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
      <footer className="k-ov-detail__foot">
        <Button size="md" onClick={facts.open}>
          {t(row.kind === 'task' ? 'detail.openTask' : 'detail.openSession')}
        </Button>
      </footer>
    </article>
  )
}

/** Loading placeholder while a waiting session's `sessions.requests` read finishes. */
export function InboxLoadingDetail() {
  const { t } = useTranslation('overview')
  return (
    <article
      className="ui-sg-card k-ov-detail k-ov-detail--inbox"
      aria-busy="true"
      aria-label={t('inbox.loadingCard')}
    >
      <div className="k-ov-detail__body k-ov-detail__body--inbox">
        <Skeleton className="h-4 w-56" />
        <Skeleton className="h-24 w-full" />
      </div>
    </article>
  )
}

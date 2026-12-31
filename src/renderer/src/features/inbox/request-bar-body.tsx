// Interactive Request Bar body docked at the bottom of the sidebar column (or under the
// narrow-window Inbox list). Lazy-loaded by `request-bar.tsx` only when a request is waiting
// or the Request Card / Undo bar is open, so the first frame pays nothing when idle.

import './inbox.css'
import { useCallback, useMemo, useRef } from 'react'
import { ArrowUp01Icon, FlowIcon, TimeScheduleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import {
  buildTaskStepSessionMap,
  canonicalWaitingKeyForRequest,
  useOverviewWaitingTargets,
} from '@renderer/features/overview/overview-model'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openOverview } from '@renderer/stores/view'
import { useInboxUiStore } from './inbox-store'
import { useInboxRequests } from './use-requests'

const LazyRequestCard = lazyPart(() => import('./request-card'))

export default function RequestBarBody({
  variant = 'activity',
}: {
  variant?: 'activity' | 'classic' | 'narrow'
}) {
  const { t, i18n } = useTranslation('overview')
  const requests = useInboxRequests(i18n.language)
  const waitingTargets = useOverviewWaitingTargets()
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const botsById = useBotsStore((s) => s.byId)
  const open = useInboxUiStore((s) => s.requestCardOpen)
  const hasUndo = useInboxUiStore((s) => s.requestCardHasUndo)
  const toggleRequestCard = useInboxUiStore((s) => s.toggleRequestCard)
  const closeRequestCard = useInboxUiStore((s) => s.closeRequestCard)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const taskIdByStepSession = useMemo(() => buildTaskStepSessionMap(tasksById), [tasksById])
  const inlineCanonicalKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const req of requests) {
      keys.add(canonicalWaitingKeyForRequest(req, sessionsById, taskIdByStepSession))
    }
    return keys
  }, [requests, sessionsById, taskIdByStepSession])

  // Put inline-answerable waiting targets first (matching Request Card order), then Inbox-only ones.
  const orderedWaiting = useMemo(() => {
    const inline: typeof waitingTargets = []
    const inboxOnly: typeof waitingTargets = []
    for (const target of waitingTargets) {
      if (inlineCanonicalKeys.has(target.key)) inline.push(target)
      else inboxOnly.push(target)
    }
    return { all: [...inline, ...inboxOnly], inboxOnly }
  }, [waitingTargets, inlineCanonicalKeys])

  const waitingCount = orderedWaiting.all.length > 0 ? orderedWaiting.all.length : requests.length

  // Deduplicated marks for the stacked circular badges (up to 3), using the shared waiting list.
  const marks = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{
      key: string
      kind: 'agent' | 'bot' | 'task' | 'routine'
      agentId: AgentId | null
      botId: string | null
      hostId: string | null
    }> = []
    const pushMark = (entry: (typeof out)[number]) => {
      if (seen.has(entry.key) || out.length >= 3) return
      seen.add(entry.key)
      out.push(entry)
    }
    if (orderedWaiting.all.length > 0) {
      for (const item of orderedWaiting.all) {
        if (item.botId && botsById[item.botId]) {
          pushMark({
            key: `bot:${item.botId}`,
            kind: 'bot',
            agentId: item.agentId,
            botId: item.botId,
            hostId: item.hostId,
          })
        } else if (item.kind === 'flow') {
          pushMark({
            key: 'task',
            kind: 'task',
            agentId: null,
            botId: null,
            hostId: item.hostId,
          })
        } else if (item.agentId) {
          pushMark({
            key: `agent:${item.agentId}:${item.hostId ?? ''}`,
            kind: 'agent',
            agentId: item.agentId,
            botId: null,
            hostId: item.hostId,
          })
        } else {
          pushMark({
            key: 'routine',
            kind: 'routine',
            agentId: null,
            botId: null,
            hostId: item.hostId,
          })
        }
        if (out.length >= 3) break
      }
      return out
    }
    for (const req of requests) {
      const agentId = req.source === 'task' ? null : req.agentId
      const hostId = req.source === 'task' ? req.hostId : req.agentHostId
      pushMark({
        key: agentId ? `agent:${agentId}:${hostId ?? ''}` : 'task',
        kind: agentId ? 'agent' : 'task',
        agentId,
        botId: null,
        hostId,
      })
      if (out.length >= 3) break
    }
    return out
  }, [orderedWaiting.all, botsById, requests])

  const namesSummary = useMemo(() => {
    const seen = new Set<string>()
    const names: string[] = []
    if (orderedWaiting.all.length > 0) {
      for (const item of orderedWaiting.all) {
        const name = item.title.trim()
        if (!name || seen.has(name)) continue
        seen.add(name)
        names.push(name)
      }
      return names.join(', ')
    }
    for (const req of requests) {
      const name = req.subtitleSession.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      names.push(name)
    }
    return names.join(', ')
  }, [orderedWaiting.all, requests])

  const handleOpenInboxFirst = useCallback(() => {
    closeRequestCard()
    useOverviewUiStore.getState().setTab('inbox')
    const first = orderedWaiting.inboxOnly[0] ?? waitingTargets[0] ?? null
    useInboxUiStore.getState().selectInboxItem(first?.key ?? null, {
      senderKey: first?.senderKey ?? null,
      narrowOpen: first !== null,
      showAllClear: false,
    })
    openOverview()
  }, [closeRequestCard, orderedWaiting.inboxOnly, waitingTargets])

  const shouldMountCard = open || hasUndo

  if (requests.length === 0 && !shouldMountCard) return null

  return (
    <>
      {requests.length > 0 && (
        <div
          className={cn(
            'k-ib-bar-wrap',
            variant === 'classic' && 'k-ib-bar-wrap--classic',
            variant === 'narrow' && 'k-ib-bar-wrap--narrow',
          )}
          data-kettu-region="request-bar"
        >
          <button
            ref={buttonRef}
            type="button"
            className="k-ib-bar"
            data-on={open ? '' : undefined}
            aria-expanded={open}
            onClick={() => toggleRequestCard(requests[0]?.key ?? null)}
          >
            <span className="k-ib-bar__marks" aria-hidden="true">
              {marks.map((m) => {
                const bot = m.botId ? botsById[m.botId] : undefined
                return (
                  <i key={m.key} className="k-ib-bar__mark">
                    {bot ? (
                      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={14} />
                    ) : m.agentId ? (
                      <AgentMark agent={m.agentId} size={14} hostId={m.hostId} />
                    ) : m.kind === 'routine' ? (
                      <Icon icon={TimeScheduleIcon} size={13} />
                    ) : (
                      <Icon icon={FlowIcon} size={13} />
                    )}
                  </i>
                )
              })}
            </span>
            <span className="k-ib-bar__text">
              <b className="k-ib-bar__title">
                {t('inbox.requests.needYou', { count: waitingCount })}
              </b>
              {namesSummary && (
                <small className="k-ib-bar__sub" dir="auto">
                  {namesSummary}
                </small>
              )}
            </span>
            <span className="k-ib-bar__chev" aria-hidden="true">
              <Icon icon={ArrowUp01Icon} size={14} stroke={2} />
            </span>
          </button>
        </div>
      )}
      {shouldMountCard && (
        <PartBoundary>
          <LazyRequestCard
            requests={requests}
            anchorRef={buttonRef}
            inboxOnlyCount={orderedWaiting.inboxOnly.length}
            onOpenInbox={handleOpenInboxFirst}
          />
        </PartBoundary>
      )}
    </>
  )
}

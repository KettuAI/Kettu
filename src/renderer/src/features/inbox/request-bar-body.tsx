// Interactive Request Bar body docked at the bottom of the sidebar column (or under the
// narrow-window Inbox list). Lazy-loaded by `request-bar.tsx` only when a request is waiting
// or the Request Card / Undo bar is open, so the first frame pays nothing when idle.

import { useMemo, useRef } from 'react'
import { ArrowUp01Icon, FlowIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { cn } from '@renderer/lib/utils'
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
  const open = useInboxUiStore((s) => s.requestCardOpen)
  const hasUndo = useInboxUiStore((s) => s.requestCardHasUndo)
  const toggleRequestCard = useInboxUiStore((s) => s.toggleRequestCard)
  const buttonRef = useRef<HTMLButtonElement>(null)

  // Deduplicated marks for the stacked circular badges (up to 3).
  const marks = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{ key: string; agentId: AgentId | null; hostId: string | null }> = []
    for (const req of requests) {
      const agentId = req.source === 'task' ? null : req.agentId
      const hostId = req.source === 'task' ? req.hostId : req.agentHostId
      const key = agentId ? `${agentId}:${hostId ?? ''}` : 'task'
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ key, agentId, hostId })
      if (out.length >= 3) break
    }
    return out
  }, [requests])

  const namesSummary = useMemo(() => {
    const seen = new Set<string>()
    const names: string[] = []
    for (const req of requests) {
      const name = req.subtitleSession.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      names.push(name)
    }
    return names.join(', ')
  }, [requests])

  const shouldMountCard = open || hasUndo

  if (requests.length === 0) {
    if (!shouldMountCard) return null
    return (
      <PartBoundary>
        <LazyRequestCard requests={requests} anchorRef={buttonRef} />
      </PartBoundary>
    )
  }

  return (
    <>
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
            {marks.map((m) => (
              <i key={m.key} className="k-ib-bar__mark">
                {m.agentId ? (
                  <AgentMark agent={m.agentId} size={14} hostId={m.hostId} />
                ) : (
                  <Icon icon={FlowIcon} size={13} />
                )}
              </i>
            ))}
          </span>
          <span className="k-ib-bar__text">
            <b className="k-ib-bar__title">
              {t('inbox.requests.needYou', { count: requests.length })}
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
      {shouldMountCard && (
        <PartBoundary>
          <LazyRequestCard requests={requests} anchorRef={buttonRef} />
        </PartBoundary>
      )}
    </>
  )
}

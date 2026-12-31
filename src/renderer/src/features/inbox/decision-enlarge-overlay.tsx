// Enlarged Decision comparison overlay rendered over the session when opened from a
// thread Decision card or the Request Bar card.

import './inbox.css'
import { useEffect } from 'react'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { hostOfPath } from '@renderer/lib/host-paths'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { focusSession, registerLiveViewer, useThreadsStore } from '@renderer/stores/threads'
import { useInboxUiStore } from './inbox-store'

export default function DecisionEnlargeOverlay() {
  const target = useInboxUiStore((s) => s.enlargedDecision)
  const close = useInboxUiStore((s) => s.closeDecisionCompare)
  const summary = useSessionsStore((s) => (target ? s.byId[target.sessionId] : undefined))
  const entry = useThreadsStore((s) => {
    if (!target) return undefined
    const raw = s.replicas[target.sessionId]?.state?.byId[target.entryId]
    return raw?.kind === 'decision' ? raw : undefined
  })

  useEffect(() => {
    if (!target) return
    void focusSession(target.sessionId)
    return registerLiveViewer(target.sessionId)
  }, [target])

  if (!target || !entry) return null

  const agentDisplay = summary ? agentName(summary.agentId, hostOfPath(summary.projectPath)) : ''

  return (
    <div
      className="k-ib-decision-overlay"
      role="dialog"
      aria-modal="true"
      data-kettu-region="decision-compare"
    >
      <div className="k-ib-decision-overlay__inner">
        <DecisionFullCard
          sessionId={target.sessionId}
          entry={entry}
          agentName={agentDisplay}
          enlarged
          onCloseEnlarge={close}
        />
      </div>
    </div>
  )
}

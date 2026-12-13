import { memo } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { shownPanel, useViewStore } from '@renderer/stores/view'
import { useSwarmContext } from './use-swarm'
import { useSwarmApprovals } from './use-swarm-approvals'
import './swarm.css'

/**
 * Compact thread-end approval prompt shown when the Swarm pane is closed and at least one
 * teammate session is waiting for user approval. Clicking `Open` opens the Swarm pane and pops
 * that approval open in place.
 */
export const SwarmThreadApprovals = memo(function SwarmThreadApprovals({
  sessionId,
}: {
  sessionId: string
}) {
  const { t } = useTranslation('session')
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const isSubagent = origin === 'subagent'
  const isBotMain = origin === 'bot_main'
  const ctx = useSwarmContext(isSubagent ? null : sessionId)
  const projects = useProjectsStore((s) => s.projects)
  const swarmPaneOpen = useViewStore(
    (s) =>
      (isBotMain || shownPanel(s, projects) === sessionId) && s.sidePane[sessionId] === 'swarm',
  )
  const { approvals } = useSwarmApprovals(
    !isSubagent && ctx.hasSwarm && !swarmPaneOpen ? ctx.coordinatorSessionId : null,
    ctx.snapshot,
  )

  if (isSubagent || !ctx.hasSwarm || swarmPaneOpen) return null

  // The coordinator's own permission cards already render inline in this thread.
  const memberApprovals = approvals.filter((approval) => approval.sessionId !== sessionId)
  if (memberApprovals.length === 0) return null

  return (
    <div className="ksw-approval-list" data-swarm-thread-approvals="">
      {memberApprovals.map((approval) => (
        <div
          key={`${approval.sessionId}:${approval.entryId}`}
          className="ksw-approval-row"
          data-swarm-approval-member={approval.memberName}
        >
          <span className="ksw-approval-row__icon" aria-hidden>
            <Glyph icon={Alert02Icon} size={14} />
          </span>
          <span className="ksw-approval-row__text">
            <span className="ksw-approval-row__who">
              {t('swarm.approval.needsApproval', { member: approval.memberName })}
            </span>
            {approval.title && (
              <>
                <span className="ksw-approval-row__sep" aria-hidden>
                  ·
                </span>
                <span className="ksw-approval-row__req" title={approval.title}>
                  {approval.title}
                </span>
              </>
            )}
          </span>
          <button
            type="button"
            className="ksw-approval-open"
            onClick={() => ctx.openSwarmApproval(approval)}
          >
            {t('swarm.approval.open')}
          </button>
        </div>
      ))}
    </div>
  )
})

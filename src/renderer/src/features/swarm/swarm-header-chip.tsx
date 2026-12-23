import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { countSwarmActivity } from '@shared/swarm'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useHeaderChip } from '@renderer/features/session/header-chip'
import { Glyph } from '@renderer/features/shell/glyph'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { shownPanel, useViewStore } from '@renderer/stores/view'
import { SWARM_ICON } from './swarm-icon'
import { useSwarmContext } from './use-swarm'
import { useSwarmApprovals } from './use-swarm-approvals'
import './swarm.css'

/**
 * Compact Swarm status chip in the session top bar: displays `N working · N needs you` (or `Done`),
 * sharing the exact same count definition as the lanes header. Hidden on non-Swarm sessions.
 */
export const SwarmHeaderChip = memo(function SwarmHeaderChip({
  sessionId,
  open,
  onToggle,
}: {
  sessionId: string
  open?: boolean
  onToggle?: () => void
}) {
  const { t } = useTranslation('session')
  const chip = useHeaderChip()
  const ctx = useSwarmContext(sessionId)
  const { approvals } = useSwarmApprovals(ctx.coordinatorSessionId, ctx.snapshot)
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const isBotMain = useSessionsStore((s) => s.byId[sessionId]?.origin === 'bot_main')
  const projects = useProjectsStore((s) => s.projects)
  const storeSwarmOpen = useViewStore(
    (s) =>
      (isBotMain || shownPanel(s, projects) === sessionId) && s.sidePane[sessionId] === 'swarm',
  )
  const swarmOpen = open ?? storeSwarmOpen

  if (!ctx.hasSwarm) return null

  const { workingCount, needsYouCount } = countSwarmActivity(ctx.snapshot, approvals, ctx.badge)
  const title = ctx.snapshot?.title || ctx.badge?.title || t('swarm.untitled')

  const tip = t('swarm.headerChip.tooltip', {
    title,
    shortcut: swarmShortcut,
  })

  return (
    <Tooltip>
      <TooltipTrigger
        render={chip(
          <button
            type="button"
            className="ksw-header-chip app-region-no-drag"
            data-open={swarmOpen ? 'true' : undefined}
            data-needs={needsYouCount > 0 ? 'true' : undefined}
            aria-pressed={swarmOpen}
            aria-label={tip}
            onClick={onToggle ?? ctx.toggleSwarmPane}
          />,
          {
            id: 'swarm',
            label: tip,
            pressed: swarmOpen,
            tone: needsYouCount > 0 ? 'needs' : workingCount > 0 ? 'running' : 'done',
            text:
              [
                workingCount > 0 && t('swarm.headerChip.working', { count: workingCount }),
                needsYouCount > 0 && t('swarm.headerChip.needsYou', { count: needsYouCount }),
              ]
                .filter(Boolean)
                .join(' · ') || t('swarm.headerChip.done'),
          },
          (size = 13) => (
            <Glyph icon={SWARM_ICON} size={size} />
          ),
        )}
      >
        <Glyph icon={SWARM_ICON} size={13} className="shrink-0" />
        {workingCount > 0 && needsYouCount > 0 ? (
          <>
            <span className="tabular-nums">
              {t('swarm.headerChip.working', { count: workingCount })}
            </span>
            <span className="ksw-header-chip__sep" aria-hidden>
              ·
            </span>
            <span className="ksw-header-chip__attn tabular-nums">
              {t('swarm.headerChip.needsYou', { count: needsYouCount })}
            </span>
          </>
        ) : workingCount > 0 ? (
          <span className="tabular-nums">
            {t('swarm.headerChip.working', { count: workingCount })}
          </span>
        ) : needsYouCount > 0 ? (
          <span className="ksw-header-chip__attn tabular-nums">
            {t('swarm.headerChip.needsYou', { count: needsYouCount })}
          </span>
        ) : (
          <span>{t('swarm.headerChip.done')}</span>
        )}
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
})

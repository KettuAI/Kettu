import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useProjectsStore } from '@renderer/stores/projects'
import { shownPanel, useViewStore } from '@renderer/stores/view'
import { SWARM_ICON } from './swarm-icon'
import { useSwarmContext } from './use-swarm'
import './swarm.css'

/**
 * 会话顶栏精简 Swarm 状态芯片：展示活跃成员与总成员数，点击直达 Swarm 面板成员视图。
 * 仅当当前会话或其根 Coordinator 存在 Swarm 时渲染（非 Swarm 会话零曝光）。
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
  const ctx = useSwarmContext(sessionId)
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const projects = useProjectsStore((s) => s.projects)
  const storeSwarmOpen = useViewStore(
    (s) => shownPanel(s, projects) === sessionId && s.sidePane[sessionId] === 'swarm',
  )
  const swarmOpen = open ?? storeSwarmOpen

  if (!ctx.hasSwarm) return null

  const activeCount =
    ctx.snapshot !== null
      ? ctx.snapshot.members.filter((m) => m.state === 'working').length
      : (ctx.badge?.activeCount ?? 0)
  const totalCount =
    ctx.snapshot !== null
      ? ctx.snapshot.members.filter((m) => m.state !== 'killed').length
      : (ctx.badge?.totalCount ?? 0)
  const title = ctx.snapshot?.title || ctx.badge?.title || t('swarm.untitled')

  const label =
    activeCount > 0
      ? t('swarm.headerChip.active', { total: totalCount, active: activeCount })
      : t('swarm.headerChip.idle', { total: totalCount })

  const tip = t('swarm.headerChip.tooltip', {
    title,
    shortcut: swarmShortcut,
  })

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="ksw-header-chip app-region-no-drag"
            data-open={swarmOpen ? 'true' : undefined}
            aria-pressed={swarmOpen}
            aria-label={tip}
            onClick={onToggle ?? (() => ctx.openSwarmPane('members'))}
          />
        }
      >
        <span
          data-kettu-slot="status-dot"
          data-status={activeCount > 0 ? 'live' : 'done'}
          className={
            activeCount > 0 ? 'ksw-dot ksw-dot--live ksw-dot--pulse' : 'ksw-dot ksw-dot--ok'
          }
        />
        <Glyph icon={SWARM_ICON} size={13} className="shrink-0" />
        <span className="tabular-nums">{label}</span>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
})

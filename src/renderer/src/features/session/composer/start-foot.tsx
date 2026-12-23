import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { GitStatus } from '@shared/git'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'
import { useWindowBottom } from '@renderer/features/theme-components/window-bottom-slot'
import { useNow } from '@renderer/lib/use-now'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { openUsage } from '@renderer/stores/view'
import { TrayStyles } from './affect-styles'
import { branchData, limitsData, placesPart, useAccountsData } from './foot-data'
import { useAgentNewestLimits } from './use-agent-plan-limits'

interface StartFootProps {
  hostId: string | null
  agentId: AgentId | null
  /** Name of the project, once one is chosen. */
  project?: string | undefined
  git?: GitStatus | null | undefined
  error?: string | null
  /** Where the session will work: its computer and project, with their menus. */
  place: ReactNode
  /** Its branch or worktree, with its menu. */
  branch?: ReactNode
  /** Chat or workflow. */
  mode?: ReactNode
}

function KettuStartFoot({ error, place, branch, mode }: StartFootProps) {
  return (
    <div className="ui-as-composer__tray kettu-tray">
      <TrayStyles />
      <span className="kettu-tray__group">
        {place}
        {branch}
      </span>
      {error && (
        <p className="kettu-tray__error" role="alert" title={error}>
          {error}
        </p>
      )}
      {mode}
    </div>
  )
}

const NO_LIMITS: never[] = []

function ThemedStartFoot({
  of,
  foot,
}: {
  of: ActiveComponent<'composer.foot'>
  foot: StartFootProps
}) {
  const { hostId, agentId, project, git, error, place, branch, mode } = foot
  const now = useNow()
  const hostName = useHostLabel(hostId)
  const limits = useAgentNewestLimits(hostId, agentId) ?? NO_LIMITS
  const own = useAgentsStore((s) => (agentId ? agentsOn(s, hostId).byId[agentId] : null))
  const accounts = useAccountsData(own, now)
  return (
    <>
      <TrayStyles />
      <Themed
        of={of}
        data={{
          ...(project ? { project } : {}),
          ...(hostId === null ? {} : { host: hostName }),
          ...branchData(git),
          ...(error ? { error } : {}),
          running: false,
          ...limitsData(limits, now),
          accounts,
        }}
        actions={{ usage: openUsage, limits: openUsage }}
        parts={{
          place,
          branch: placesPart(of.template.children, 'mode') ? (
            branch
          ) : (
            <>
              {branch}
              {mode}
            </>
          ),
          mode,
          agent: (size) =>
            agentId && <AgentMark agent={agentId} size={size ?? 14} hostId={hostId} />,
        }}
        fallback={<KettuStartFoot {...foot} />}
      />
    </>
  )
}

/**
 * The row under the composer before a session has begun. A theme that hides the row in a session
 * does not hide it here, where the project is chosen.
 */
export function StartFoot(foot: StartFootProps) {
  const themed = useThemeComponent('composer.foot')
  const layout = useThemeLayout('composer.foot')
  const focused = usePaneFocused()
  const moved = layout?.at === 'window.bottom' && layout.show !== false
  const bottom = useWindowBottom(focused && moved)
  const drawn = themed ? <ThemedStartFoot of={themed} foot={foot} /> : <KettuStartFoot {...foot} />
  return moved ? bottom && createPortal(drawn, bottom) : drawn
}

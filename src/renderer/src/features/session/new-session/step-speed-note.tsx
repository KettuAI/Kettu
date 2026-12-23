import { useTranslation } from 'react-i18next'
import { hostIsSince } from '@shared/project-menu'
import { applyStepTier, STEP_SPEED_SINCE } from '@shared/workflow-fast'
import type { StepPick } from '@shared/workflow'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useStepSpeedName } from './step-speed-name'

/**
 * Says at which speed a step runs when it cannot run at the one it is pinned to: its model or
 * account does not offer it, or the computer that runs the task is too old to keep it.
 */
export function StepSpeedNote({
  pick,
  taskHostId,
  hostId = taskHostId,
  className,
}: {
  pick: StepPick | null
  /** The computer that runs the task. */
  taskHostId: string | null
  /** The computer that runs the step, when another. */
  hostId?: string | null
  className?: string
}) {
  const { t } = useTranslation('session')
  const version = useProjectHostVersion(taskHostId)
  const speed = useStepSpeedName(pick, hostId)
  const entry = useAgentOptionsStore((s) => (pick ? optionsOn(s, hostId)[pick.agentId] : undefined))
  if (!pick?.serviceTier || !speed) return null
  const offered = applyStepTier({}, entry, pick.model, pick.serviceTier)
  if (offered && hostIsSince(version, STEP_SPEED_SINCE)) return null
  return (
    <p role="status" className={cn('text-hint text-warning', className)}>
      {!offered
        ? t('newSession.workflow.speedNotOffered', { speed })
        : pick.fast
          ? t('newSession.workflow.speedOlderFast', { speed })
          : t('newSession.workflow.speedOlderStandard', { speed })}
    </p>
  )
}

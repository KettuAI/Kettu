import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import { startAgain } from './start-again'
import { allFailed, canStart } from './start-options'

/**
 * Why the picked agent did not start, or, while none is picked, why each agent that could be did
 * not, with the button that lets them start again.
 */
export function FailedAgentsLine({
  picked,
  agents,
  hostId,
}: {
  picked: AgentStatus | undefined
  agents: AgentStatus[]
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  const failed = picked
    ? picked.state === 'failed'
      ? [picked]
      : []
    : allFailed(agents)
      ? agents.filter((status) => canStart(status) && !status.hidden)
      : []
  if (failed.length === 0) return null
  const text = failed
    .map(({ name, detail }) => detail ?? t('newSession.agentMenu.failedLong', { agent: name }))
    .join(' ')
  const retry = () =>
    void startAgain(
      hostId,
      failed.map(({ id }) => id),
    )
  return (
    <div className="flex min-w-0 items-center gap-2 px-2.75" data-testid="failed-agents">
      <p className="truncate text-xs text-destructive" title={text}>
        {text}
      </p>
      <Button variant="outline" size="xs" className="shrink-0" onClick={retry}>
        {t('newSession.agentMenu.retry')}
      </Button>
    </div>
  )
}

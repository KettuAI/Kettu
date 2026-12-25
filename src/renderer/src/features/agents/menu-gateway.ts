// The gateway an agent's own configuration names, as the model menu and the agent's page tell it:
// its name, and why its models cannot be read or used.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentGateway, AgentGatewayTrouble } from '@shared/agent-gateway'
import type { AgentStatus } from '@shared/agent-host'
import type { RefreshPhase } from '@renderer/components/refresh'
import type { ProviderProblem } from '@renderer/features/settings/providers/provider-problem-kind'
import { hostAt } from '@renderer/lib/host'

export interface MenuGateway {
  title: string
  /** What the menu's head says of it; null while it answers. */
  trouble: string | null
  /** Nothing runs at its address, so none of its models can answer. */
  down: boolean
  /** The tag of a model it began to list lately. */
  newLabel: string
}

const PROBLEM_OF: Record<AgentGatewayTrouble, ProviderProblem> = {
  'not-running': { kind: 'notRunning', fix: 'retry' },
  unreachable: { kind: 'unreachable', fix: 'retry' },
  'key-refused': { kind: 'keyInvalid', fix: 'retry' },
}

export const gatewayProblemOf = ({ trouble }: AgentGateway): ProviderProblem | null =>
  trouble && PROBLEM_OF[trouble]

/** A refresh button's phase, without the check for a gateway whose models could not be read. */
export const gatewayRefreshPhase = (
  phase: RefreshPhase,
  gateway: AgentGateway | undefined,
): RefreshPhase => (phase === 'done' && gateway?.trouble ? 'idle' : phase)

export const refreshAgentGateway = (
  hostId: string | null,
  agentId: AgentStatus['id'],
  force: boolean,
): Promise<void> => hostAt(hostId, 'agents.refreshGateway', { agentId, force })

/** The gateway behind the models a menu shows, whose list is read again when the menu opens. */
export function useMenuGateway(
  hostId: string | null,
  status: AgentStatus | undefined,
  open: boolean,
): MenuGateway | null {
  const { t } = useTranslation('settings')
  const gateway = status?.gateway
  const trouble = gateway?.trouble ?? null
  const agentId = gateway ? status.id : null

  useEffect(() => {
    if (open && agentId) void refreshAgentGateway(hostId, agentId, false).catch(() => {})
  }, [open, hostId, agentId])

  return useMemo(
    () =>
      agentId === null
        ? null
        : {
            title: t('agents.gateway.title'),
            trouble: trouble && t(`providers.problem.${PROBLEM_OF[trouble].kind}`),
            down: trouble === 'not-running',
            newLabel: t('providers.models.new'),
          },
    [agentId, trouble, t],
  )
}

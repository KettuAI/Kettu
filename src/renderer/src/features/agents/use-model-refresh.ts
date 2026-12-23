// Reading an agent's models again by hand.

import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { useRefresh, type RefreshPhase } from '@renderer/components/refresh'
import { toast } from '@renderer/components/ui/toast'
import { refreshPreparedForAgent } from '@renderer/features/session/new-session/prepared'
import { agentNeed } from '@renderer/features/session/new-session/start-options'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { refreshAgentOptions } from '@renderer/stores/agent-options'
import { scopeOfHost } from '@renderer/stores/host-scope'

/** Reads the agent's models now; null while it cannot, such as one not signed in. */
export function useModelRefresh(
  hostId: string | null,
  status: AgentStatus | undefined,
): { phase: RefreshPhase; refresh: () => void } | null {
  const { t } = useTranslation('composer')
  const { run, phase } = useRefresh()
  // Only a host that says so can: older ones do not know the request.
  const told = scopeOfHost(hostId).useInfoStore((s) => s.info?.refreshOptions === true)
  const able = isWeb || hostId !== null ? told : true
  const agentId = status?.id
  const name = status?.name ?? ''

  const refresh = useCallback(() => {
    if (!agentId || phase === 'turning') return
    run(async () => {
      const result = await refreshAgentOptions(hostId, agentId)
      if (result !== 'read') throw new Error(t(`agentPicker.refresh.${result}`, { agent: name }))
      refreshPreparedForAgent(hostId, agentId)
    }).catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }, [agentId, hostId, name, phase, run, t])

  if (!able || !status || status.disabled || agentNeed(status) !== null) return null
  return { phase, refresh }
}

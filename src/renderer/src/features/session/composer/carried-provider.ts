import { useEffect, useRef } from 'react'
import {
  resolveProviderRoute,
  routeModelOf,
  routeUpstreamProtocol,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { providerModelsCleared, type ModelProvider } from '@shared/providers'
import { harnessOf, type AgentId, type SessionProviderView, type SessionView } from '@shared/thread'
import {
  setPendingSwitch,
  setProviderSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'

/**
 * The session's model provider as another agent goes on with it, or null when that agent cannot
 * use it: it is not set up for the agent, lacks the model or speaks no protocol the agent does.
 * The host decides the same way for a switch that names no provider.
 */
export function carriedProvider(
  agentId: AgentId,
  current: SessionProviderView | null,
  providers: readonly ModelProvider[],
  configs: Readonly<Partial<Record<AgentId, AgentProvidersConfig>>>,
): SessionProviderView | null {
  if (!current) return null
  const provider = providers.find((item) => item.id === current.providerId)
  const binding = configs[agentId]?.bindings.find((b) => b.providerId === current.providerId)
  if (!provider || !binding || providerModelsCleared(provider)) return null
  if (!provider.models.some((model) => model.id === current.model)) return null
  const route = resolveProviderRoute(
    harnessOf(agentId),
    provider,
    binding,
    routeModelOf(provider, current.model),
  )
  const protocol = routeUpstreamProtocol(route)
  return protocol ? { providerId: current.providerId, protocol, model: current.model } : null
}

/**
 * Drops what is staged here when the session's provider was picked in another window or on another
 * device meanwhile: that is the last choice. `own`: a request of this composer is under way.
 */
export function useLastProviderChoice(
  sessionId: string,
  /** Null while the session is not read yet. */
  session: Pick<SessionView, 'provider' | 'pendingProvider'> | null,
  own: boolean,
): void {
  const chosen = session?.pendingProvider ? session.pendingProvider.provider : session?.provider
  const id = chosen?.providerId
  const known = session !== null
  const seen = useRef<{ sessionId: string; id: string | undefined } | null>(null)
  useEffect(() => {
    if (!known) return
    const before = seen.current
    seen.current = { sessionId, id }
    if (!before || before.sessionId !== sessionId || before.id === id || own) return
    setPendingSwitch(sessionId, null)
    // The note about a change already made stays.
    const staged = useAgentSwitchStore.getState().providers[sessionId]
    if (staged?.mode === 'handoff') setProviderSwitch(sessionId, null)
  }, [sessionId, id, known, own])
}

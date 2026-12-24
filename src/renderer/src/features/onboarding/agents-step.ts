import type { AgentStatus } from '@shared/agent-host'
import { errorMessage } from '@renderer/lib/host'
import { allFailed } from '@renderer/features/session/new-session/start-options'
import {
  menuAgents,
  type AgentsLoadStatus,
  type AgentsStore,
  type AgentsStoreHook,
} from '@renderer/stores/agents'

export type OnboardingAgentsPhase = 'loading' | 'failed' | 'empty' | 'unstarted' | 'ready'

export interface OnboardingAgentsStepState {
  phase: OnboardingAgentsPhase
  agents: AgentStatus[]
  /** Whether an agent has started, which alone makes the heading call them ready. */
  started: boolean
  error: string | null
  canRetry: boolean
  canSkip: boolean
  canStart: boolean
}

/** Shared stable empty list so Zustand selectors never allocate fresh arrays while unloaded. */
export const NO_ONBOARDING_AGENTS: AgentStatus[] = []

/** Visible runnable agents for the onboarding list (excluding the dev fake agent). */
export function selectOnboardingAgents(
  state: Pick<AgentsStore, 'loaded' | 'order' | 'byId'>,
): AgentStatus[] {
  if (!state.loaded) return NO_ONBOARDING_AGENTS
  return menuAgents(state.order, state.byId).filter((a) => a.id !== 'fake-agent')
}

/** Derives onboarding's Agents step phase and action availability from store fields. */
export function resolveOnboardingAgentsStep(
  loaded: boolean,
  loadStatus: AgentsLoadStatus,
  loadError: string | null,
  agents: AgentStatus[],
): OnboardingAgentsStepState {
  if (loaded) {
    const phase: OnboardingAgentsPhase =
      agents.length === 0 ? 'empty' : allFailed(agents) ? 'unstarted' : 'ready'
    return {
      phase,
      agents,
      started: agents.some((agent) => agent.state === 'ready'),
      error: null,
      canRetry: phase === 'unstarted',
      canSkip: phase !== 'ready',
      canStart: phase === 'ready',
    }
  }
  if (loadStatus === 'failed') {
    return {
      phase: 'failed',
      agents: NO_ONBOARDING_AGENTS,
      started: false,
      error: loadError?.trim() || null,
      canRetry: true,
      canSkip: true,
      canStart: false,
    }
  }
  return {
    phase: 'loading',
    agents: NO_ONBOARDING_AGENTS,
    started: false,
    error: null,
    canRetry: false,
    canSkip: false,
    canStart: false,
  }
}

/** Whether entering or retrying the onboarding Agents step should request `agents.list`. */
export function shouldLoadOnboardingAgents(
  state: Pick<AgentsStore, 'loaded' | 'loadStatus'>,
): boolean {
  return !state.loaded && (state.loadStatus === 'idle' || state.loadStatus === 'failed')
}

/**
 * Loads or retries local agents for onboarding when not already loaded or in flight.
 * Returns true when a refresh was started, false when skipped.
 */
export async function loadOnboardingAgents(
  store: Pick<AgentsStoreHook, 'getState'>,
): Promise<boolean> {
  const state = store.getState()
  if (!shouldLoadOnboardingAgents(state)) return false
  try {
    await state.refresh()
  } catch (error: unknown) {
    console.warn(`Could not read the agents: ${errorMessage(error)}`)
  }
  return true
}

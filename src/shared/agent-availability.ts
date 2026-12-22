// Shared pure helpers for agent availability across sign-in prompts, delegation pickers,
// Settings > Agents list ordering, and the Default agent selector (#6726).

import type { AgentStatus } from './agent-host'
import {
  hasUsableBoundProvider,
  supportsModelProviders,
  type AgentProvidersConfig,
} from './agent-providers'
import { harnessOf, type AgentId, type HarnessId } from './agents'
import type { ModelProvider, ProviderModelSelection } from './providers'
import type { DefaultAgentUnset, SettingsFile } from './settings'

/** Minimal Model API provider shape needed for usability routing checks. */
export type AgentOverlayProvider = Pick<ModelProvider, 'id' | 'endpoints'> &
  Partial<ProviderModelSelection> & {
    status?: { protocols?: ModelProvider['status']['protocols'] }
  }

/** Optional per-host Model API provider store slice overlaid on top of `AgentStatus`. */
export interface AgentProviderOverlay {
  readonly providers?: readonly AgentOverlayProvider[]
  readonly configs?: Readonly<Partial<Record<AgentId, AgentProvidersConfig>>>
  readonly loaded?: boolean
}

/** Resolved Model API source state for an agent after combining `AgentStatus` and store overlay. */
export interface EffectiveAgentSourceState {
  providerCapable: boolean
  officialDisabled: boolean
  hasUsableProvider: boolean
}

/** Whether an enabled, installed agent has a usable model source right now. */
export type AgentSourceStatus = 'ready' | 'needs_sign_in' | 'no_model_source'

/** Availability state of a target agent in delegation selectors. */
export type TargetAgentAvailabilityState =
  'ready' | 'needs_sign_in' | 'no_model_source' | 'installing' | 'failed'

export type AgentSourceStatusInput = Pick<
  AgentStatus,
  'id' | 'signIn' | 'officialDisabled' | 'hasUsableProvider'
> & {
  harnessId?: HarnessId
}

export type AgentSignInPromptInput = AgentSourceStatusInput &
  Pick<AgentStatus, 'registered' | 'disabled'>

export type TargetAgentStateInput = AgentSourceStatusInput & Pick<AgentStatus, 'state' | 'task'>

/**
 * Resolves an agent's effective `officialDisabled` and `hasUsableProvider` flags by combining
 * `AgentStatus` with any loaded or optimistically updated host provider config overlay.
 */
export function resolveAgentProviderState(
  status: Pick<AgentStatus, 'id' | 'officialDisabled' | 'hasUsableProvider'> & {
    harnessId?: HarnessId
  },
  overlay?: AgentProviderOverlay,
): EffectiveAgentSourceState {
  const harnessId = status.harnessId ?? harnessOf(status.id)
  const providerCapable = supportsModelProviders(harnessId)
  if (!providerCapable) {
    return { providerCapable: false, officialDisabled: false, hasUsableProvider: false }
  }
  const configs = overlay?.configs
  const hasConfigEntry = configs !== undefined && Object.hasOwn(configs, status.id)
  const config = hasConfigEntry ? configs[status.id] : undefined

  const officialDisabled = hasConfigEntry
    ? config?.officialDisabled === true
    : status.officialDisabled === true

  const providers = overlay?.providers ?? []
  const hasUsableProvider = hasConfigEntry
    ? overlay?.loaded === true || providers.length > 0
      ? hasUsableBoundProvider(harnessId, config, providers)
      : status.hasUsableProvider === true
    : overlay?.loaded === true && providers.length > 0
      ? false
      : status.hasUsableProvider === true

  return { providerCapable, officialDisabled, hasUsableProvider }
}

/**
 * Classifies an agent's model-source readiness:
 * - `'ready'` when at least one usable bound Model API exists, or official source is enabled and
 *   does not require sign-in;
 * - `'no_model_source'` when the official source is disabled and no usable Model API exists;
 * - `'needs_sign_in'` when the official source is enabled, requires sign-in, and no usable Model
 *   API covers it.
 */
export function resolveAgentSourceStatus(
  status: AgentSourceStatusInput,
  overlay?: AgentProviderOverlay,
): AgentSourceStatus {
  const { officialDisabled, hasUsableProvider } = resolveAgentProviderState(status, overlay)
  if (hasUsableProvider) return 'ready'
  if (officialDisabled) return 'no_model_source'
  return status.signIn === 'required' ? 'needs_sign_in' : 'ready'
}

/**
 * Whether sidebar notices and the Settings attention dot should prompt the user to sign this agent
 * in. Disabled, unregistered, official-disabled, and custom-provider-backed agents never prompt.
 */
export function needsAgentSignInPrompt(
  status: AgentSignInPromptInput | undefined,
  overlay?: AgentProviderOverlay,
): boolean {
  if (!status || status.registered === false || status.disabled) return false
  return resolveAgentSourceStatus(status, overlay) === 'needs_sign_in'
}

/**
 * Resolves a delegation target agent's state for cross-host and local pickers, distinguishing
 * official sign-in required from an agent whose official source is off with no usable Model API.
 */
export function resolveTargetAgentState(
  status: TargetAgentStateInput,
  overlay?: AgentProviderOverlay,
): TargetAgentAvailabilityState {
  if (
    status.state === 'installing' ||
    (status.task?.kind === 'install' && status.task.state === 'running')
  ) {
    return 'installing'
  }
  if (status.state === 'failed') return 'failed'
  return resolveAgentSourceStatus(status, overlay)
}

/**
 * Orders registered agents for Settings > Agents while keeping a single card: enabled agents stay
 * first in their original relative order, and disabled agents stably sink to the bottom.
 */
export function sortAgentsForSettingsList<T extends { disabled?: boolean }>(
  agents: readonly T[],
): T[] {
  const enabled: T[] = []
  const disabled: T[] = []
  for (const agent of agents) {
    if (agent.disabled) disabled.push(agent)
    else enabled.push(agent)
  }
  return [...enabled, ...disabled]
}

type DefaultAgentSettings = Pick<
  SettingsFile['general'],
  'defaultAgent' | 'defaultAgentUnset' | 'lastUsedAgent'
>

/**
 * The agent new sessions start with on the computer these settings are of, before checking that it
 * can start there: the chosen one, else the last used one unless the user wants to be asked.
 */
export function startingAgent(general: DefaultAgentSettings): AgentId | null {
  if (general.defaultAgent !== null) return general.defaultAgent
  return general.defaultAgentUnset === 'last' ? (general.lastUsedAgent ?? null) : null
}

/** What the Default agent control shows as chosen. */
export function defaultAgentChoice(general: DefaultAgentSettings): AgentId | DefaultAgentUnset {
  return general.defaultAgent ?? general.defaultAgentUnset ?? 'ask'
}

/** The change that makes `choice` the Default agent; an older host takes only the old field. */
export function defaultAgentPatch(
  choice: AgentId | DefaultAgentUnset,
  general: DefaultAgentSettings,
): Partial<DefaultAgentSettings> {
  if (choice !== 'last' && choice !== 'ask') return { defaultAgent: choice }
  return {
    defaultAgent: null,
    ...(general.defaultAgentUnset !== undefined ? { defaultAgentUnset: choice } : {}),
  }
}

export type DefaultAgentTriggerKind = 'ask' | 'active' | 'disabled' | 'unavailable'

export interface DefaultAgentSettingState<T extends { id: AgentId; disabled?: boolean }> {
  /** Selectable enabled startable agents shown in the Default agent dropdown menu. */
  options: T[]
  /** Configured default agent record when `defaultAgent` is set and known on this host. */
  configuredAgent: T | null
  /** How the trigger should represent the current value. */
  triggerKind: DefaultAgentTriggerKind
  /**
   * When the configured default agent is disabled, the enabled startable agent that New session
   * actually falls back to (matching `resolveHostDefaultAgent`), or null when none can start.
   */
  fallbackAgent: T | null
}

/**
 * Computes the dropdown options, trigger presentation, and disabled-fallback feedback for the
 * Settings > Agents > Default agent control without mutating `general.defaultAgent`.
 */
export function resolveDefaultAgentSettingState<
  T extends { id: AgentId; disabled?: boolean },
>(input: {
  defaultAgent: AgentId | null
  disabledAgents: readonly AgentId[]
  registeredAgents: readonly T[]
  startableAgents: readonly T[]
}): DefaultAgentSettingState<T> {
  const options = input.startableAgents.filter(
    (agent) => agent.id !== 'fake-agent' && agent.disabled !== true,
  )
  if (input.defaultAgent === null) {
    return {
      options,
      configuredAgent: null,
      triggerKind: 'ask',
      fallbackAgent: null,
    }
  }
  const configuredAgent =
    input.registeredAgents.find((agent) => agent.id === input.defaultAgent) ?? null
  const isDisabled =
    input.disabledAgents.includes(input.defaultAgent) || configuredAgent?.disabled === true
  if (isDisabled) {
    return {
      options,
      configuredAgent,
      triggerKind: 'disabled',
      fallbackAgent: options[0] ?? null,
    }
  }
  if (options.some((agent) => agent.id === input.defaultAgent)) {
    return {
      options,
      configuredAgent,
      triggerKind: 'active',
      fallbackAgent: null,
    }
  }
  return {
    options,
    configuredAgent,
    triggerKind: 'unavailable',
    fallbackAgent: null,
  }
}

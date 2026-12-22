// Orchestrates the multi-step Add Agent flow (create/enable -> proxy -> color -> listed ->
// bind providers -> disable official -> Codebuddy site -> API key) with checkpointed retry and
// rollback support. Once an agent has been created (or a default harness enabled), its agentId
// and completed steps are preserved so retries never call addAgent() a second time and only run
// unfinished or modified post-creation steps.

import type { CodebuddySite } from './agents'
import { DEFAULT_AGENT_PROXY, type AgentColor, type AgentProxySettings } from './settings'
import type { AgentId, HarnessId } from './thread'

export type AddAgentFolderChoice = 'default' | 'new' | 'existing'

export interface AddAgentIdentity {
  hostId: string | null
  harnessId: HarnessId
  useDefault: boolean
  name: string
  folder: AddAgentFolderChoice
  existingFolder: string | null
  agySharedConfig: boolean
}

export interface AddAgentConfigInput {
  /** Per-agent proxy override, or null / `{ mode: 'follow' }` when inheriting the global proxy. */
  agentProxy: AgentProxySettings | null
  /** Explicit badge color chosen by the user, or null when untouched or using default folder. */
  color: AgentColor | null
  /** Whether the chosen harness supports static model providers. */
  supportsProviders: boolean
  /** Usable provider IDs selected to bind to the agent. */
  selectedProviderIds: readonly string[]
  /** The user switched some off, which has to be saved even when none is left on. */
  providersDecided?: boolean
  /** Whether the official/native source should stay enabled (false disables it). */
  officialEnabled: boolean
  /** Codebuddy site for key-only added agents, or null when not applicable. */
  codebuddySite: CodebuddySite | null
  /** API key to write after creation, or null when not writing an API key. */
  apiKey: string | null
}

export interface AddAgentPlan {
  identity: AddAgentIdentity
  config: AddAgentConfigInput
}

export type AddAgentPostCreateFailurePhase =
  'proxy' | 'listed' | 'providers' | 'official_disabled' | 'codebuddy_site' | 'api_key'

export type AddAgentFailurePhase = 'create' | 'enable_default' | AddAgentPostCreateFailurePhase

export type AddAgentPartialFailureMessageKey =
  | 'agents.add.partialFailedProxy'
  | 'agents.add.partialFailedListed'
  | 'agents.add.partialFailedProviders'
  | 'agents.add.partialFailedOfficialDisabled'
  | 'agents.add.partialFailedNativeDisabled'
  | 'agents.add.partialFailedCodebuddySite'
  | 'agents.add.partialFailedApiKey'

export interface AddAgentCompletedSteps {
  /** True once a default harness has been registered via settings.update. */
  defaultEnabled: boolean
  /** Last successfully written proxy override (null means default 'follow'). */
  appliedProxy: AgentProxySettings | null
  /** Last successfully written badge color, or null if untouched / not yet written. */
  appliedColor: AgentColor | null
  /** True once the host has listed the agent in the agents store. */
  listed: boolean
  /** Last successfully bound provider IDs, or null if not yet written. */
  appliedProviderIds: readonly string[] | null
  /** Last successfully written officialDisabled flag, or null if not yet written. */
  appliedOfficialDisabled: boolean | null
  /** Last successfully written Codebuddy site, or null if not yet written. */
  appliedCodebuddySite: CodebuddySite | null
  /** True once the API key has been written. */
  apiKeyApplied: boolean
}

export interface AddAgentCheckpoint {
  agentId: AgentId
  identity: AddAgentIdentity
  /** True when Kettu created a managed config folder (`folder === 'new'` for an added agent). */
  createdFolder: boolean
  completed: AddAgentCompletedSteps
}

export interface AddAgentFlowState {
  checkpoint: AddAgentCheckpoint | null
  lastErrorPhase: AddAgentFailurePhase | null
}

export const INITIAL_ADD_AGENT_FLOW_STATE: AddAgentFlowState = {
  checkpoint: null,
  lastErrorPhase: null,
}

export function resetAddAgentFlowState(): AddAgentFlowState {
  return {
    checkpoint: null,
    lastErrorPhase: null,
  }
}

export interface AddAgentCreateCall {
  harnessId: HarnessId
  name: string
  folder: string | null
  sharedConfig?: boolean
}

export interface AddAgentFlowDeps {
  addAgent: (params: AddAgentCreateCall) => Promise<AgentId>
  enableDefaultAgent: (
    harnessId: HarnessId,
    agentProxy: AgentProxySettings | null,
  ) => Promise<unknown>
  setAgentProxy: (agentId: AgentId, agentProxy: AgentProxySettings) => Promise<unknown>
  setAgentColor: (agentId: AgentId, color: AgentColor) => Promise<unknown>
  waitForListed: (agentId: AgentId) => Promise<unknown>
  bindProviders: (agentId: AgentId, providerIds: string[]) => Promise<unknown>
  setOfficialDisabled: (agentId: AgentId, disabled: boolean) => Promise<unknown>
  setCodebuddySite: (agentId: AgentId, site: CodebuddySite) => Promise<unknown>
  setApiKey: (agentId: AgentId, key: string) => Promise<unknown>
  /** Notified immediately when the agent is created and whenever a subsequent step completes. */
  onCheckpoint?: (checkpoint: AddAgentCheckpoint) => void
}

export type AddAgentFlowOutcome =
  | {
      kind: 'completed'
      agentId: AgentId
      state: AddAgentFlowState
    }
  | {
      kind: 'create_failed'
      phase: 'create' | 'enable_default'
      error: unknown
      state: AddAgentFlowState
    }
  | {
      kind: 'partial_failure'
      phase: AddAgentPostCreateFailurePhase
      agentId: AgentId
      error: unknown
      checkpoint: AddAgentCheckpoint
      state: AddAgentFlowState
    }
  | {
      kind: 'identity_mismatch'
      checkpoint: AddAgentCheckpoint
      state: AddAgentFlowState
    }

export interface AddAgentRollbackDeps {
  removeAgent: (agentId: AgentId, trash: boolean) => Promise<unknown>
}

export type AddAgentRollbackOutcome =
  | {
      kind: 'noop'
      state: AddAgentFlowState
    }
  | {
      kind: 'rolled_back'
      agentId: AgentId
      trashedFolder: boolean
      state: AddAgentFlowState
    }
  | {
      kind: 'rollback_failed'
      agentId: AgentId
      error: unknown
      state: AddAgentFlowState
    }

type NormalizedAgentProxy = Exclude<AgentProxySettings, { mode: 'follow' }>

function normalizeAgentProxy(proxy: AgentProxySettings | null): NormalizedAgentProxy | null {
  if (!proxy || proxy.mode === 'follow') return null
  if (proxy.mode === 'direct') return { mode: 'direct' }
  return {
    mode: 'custom',
    url: proxy.url.trim(),
    noProxy: proxy.noProxy.trim(),
  }
}

export function sameAddAgentProxy(
  a: AgentProxySettings | null,
  b: AgentProxySettings | null,
): boolean {
  const na = normalizeAgentProxy(a)
  const nb = normalizeAgentProxy(b)
  if (na === null && nb === null) return true
  if (na === null || nb === null) return false
  if (na.mode !== nb.mode) return false
  if (na.mode === 'direct') return true
  return nb.mode === 'custom' && na.url === nb.url && na.noProxy === nb.noProxy
}

export function isSameAddAgentIdentity(a: AddAgentIdentity, b: AddAgentIdentity): boolean {
  return (
    a.hostId === b.hostId &&
    a.harnessId === b.harnessId &&
    a.useDefault === b.useDefault &&
    a.name === b.name &&
    a.folder === b.folder &&
    a.existingFolder === b.existingFolder &&
    a.agySharedConfig === b.agySharedConfig
  )
}

export function addAgentPartialFailureMessageKey(
  phase: AddAgentPostCreateFailurePhase,
  isNativeProviders: boolean,
): AddAgentPartialFailureMessageKey {
  switch (phase) {
    case 'proxy':
      return 'agents.add.partialFailedProxy'
    case 'listed':
      return 'agents.add.partialFailedListed'
    case 'providers':
      return 'agents.add.partialFailedProviders'
    case 'official_disabled':
      return isNativeProviders
        ? 'agents.add.partialFailedNativeDisabled'
        : 'agents.add.partialFailedOfficialDisabled'
    case 'codebuddy_site':
      return 'agents.add.partialFailedCodebuddySite'
    case 'api_key':
      return 'agents.add.partialFailedApiKey'
  }
}

function dedupeProviderIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function cloneProxy(proxy: AgentProxySettings | null): AgentProxySettings | null {
  const normalized = normalizeAgentProxy(proxy)
  if (!normalized) return null
  return normalized.mode === 'direct' ? { mode: 'direct' } : { ...normalized }
}

function cloneCompleted(completed: AddAgentCompletedSteps): AddAgentCompletedSteps {
  return {
    defaultEnabled: completed.defaultEnabled,
    appliedProxy: cloneProxy(completed.appliedProxy),
    appliedColor: completed.appliedColor,
    listed: completed.listed,
    appliedProviderIds: completed.appliedProviderIds ? [...completed.appliedProviderIds] : null,
    appliedOfficialDisabled: completed.appliedOfficialDisabled,
    appliedCodebuddySite: completed.appliedCodebuddySite,
    apiKeyApplied: completed.apiKeyApplied,
  }
}

function cloneCheckpoint(checkpoint: AddAgentCheckpoint): AddAgentCheckpoint {
  return {
    agentId: checkpoint.agentId,
    identity: { ...checkpoint.identity },
    createdFolder: checkpoint.createdFolder,
    completed: cloneCompleted(checkpoint.completed),
  }
}

function emptyCompleted(): AddAgentCompletedSteps {
  return {
    defaultEnabled: false,
    appliedProxy: null,
    appliedColor: null,
    listed: false,
    appliedProviderIds: null,
    appliedOfficialDisabled: null,
    appliedCodebuddySite: null,
    apiKeyApplied: false,
  }
}

/**
 * Runs or resumes the multi-step Add Agent flow from `previous`.
 *
 * - If `previous.checkpoint` exists and matches `plan.identity`, reuses its `agentId` and runs
 *   only unfinished (or modified) post-creation steps — `deps.addAgent` is never called again.
 * - If `previous.checkpoint` exists but `plan.identity` differs (for example, harness, folder,
 *   name, or host changed), refuses to duplicate or misapply config and returns `identity_mismatch`.
 * - If `deps.addAgent` or `deps.enableDefaultAgent` itself fails, returns `create_failed` with no
 *   checkpoint so a subsequent retry starts cleanly.
 * - If any post-creation step fails, returns `partial_failure` carrying the updated checkpoint.
 * - Once every required step succeeds, returns `completed` with a cleared flow state.
 */
export async function runAddAgentFlow(
  previous: AddAgentFlowState,
  plan: AddAgentPlan,
  deps: AddAgentFlowDeps,
): Promise<AddAgentFlowOutcome> {
  if (
    previous.checkpoint !== null &&
    !isSameAddAgentIdentity(previous.checkpoint.identity, plan.identity)
  ) {
    return {
      kind: 'identity_mismatch',
      checkpoint: cloneCheckpoint(previous.checkpoint),
      state: previous,
    }
  }

  let checkpoint: AddAgentCheckpoint
  const desiredProxy = normalizeAgentProxy(plan.config.agentProxy)

  const emitCheckpoint = (): AddAgentCheckpoint => {
    const snapshot = cloneCheckpoint(checkpoint)
    deps.onCheckpoint?.(snapshot)
    return snapshot
  }

  const failAfterCreate = (
    phase: AddAgentPostCreateFailurePhase,
    error: unknown,
  ): AddAgentFlowOutcome => {
    const snapshot = cloneCheckpoint(checkpoint)
    return {
      kind: 'partial_failure',
      phase,
      agentId: snapshot.agentId,
      error,
      checkpoint: snapshot,
      state: {
        checkpoint: snapshot,
        lastErrorPhase: phase,
      },
    }
  }

  if (previous.checkpoint !== null) {
    checkpoint = cloneCheckpoint(previous.checkpoint)
  } else if (plan.identity.useDefault) {
    try {
      await deps.enableDefaultAgent(plan.identity.harnessId, desiredProxy)
    } catch (error) {
      return {
        kind: 'create_failed',
        phase: 'enable_default',
        error,
        state: {
          checkpoint: null,
          lastErrorPhase: 'enable_default',
        },
      }
    }
    checkpoint = {
      agentId: plan.identity.harnessId,
      identity: { ...plan.identity },
      createdFolder: false,
      completed: {
        ...emptyCompleted(),
        defaultEnabled: true,
        appliedProxy: cloneProxy(desiredProxy),
      },
    }
    emitCheckpoint()
  } else {
    let createdId: AgentId
    try {
      createdId = await deps.addAgent({
        harnessId: plan.identity.harnessId,
        name: plan.identity.name,
        folder: plan.identity.folder === 'new' ? null : plan.identity.existingFolder,
        ...(plan.identity.harnessId === 'antigravity'
          ? { sharedConfig: plan.identity.agySharedConfig }
          : {}),
      })
    } catch (error) {
      return {
        kind: 'create_failed',
        phase: 'create',
        error,
        state: {
          checkpoint: null,
          lastErrorPhase: 'create',
        },
      }
    }
    checkpoint = {
      agentId: createdId,
      identity: { ...plan.identity },
      createdFolder: plan.identity.folder === 'new',
      completed: emptyCompleted(),
    }
    emitCheckpoint()
  }

  const { agentId, identity, completed } = checkpoint

  // Step: per-agent proxy (for added agents, or default agents whose proxy changed on retry).
  if (!sameAddAgentProxy(completed.appliedProxy, desiredProxy)) {
    try {
      await deps.setAgentProxy(agentId, desiredProxy ?? DEFAULT_AGENT_PROXY)
      completed.appliedProxy = cloneProxy(desiredProxy)
      emitCheckpoint()
    } catch (error) {
      return failAfterCreate('proxy', error)
    }
  }

  // Step: optional badge color (best-effort; failure leaves appliedColor unchanged for later retries).
  if (
    !identity.useDefault &&
    plan.config.color !== null &&
    completed.appliedColor !== plan.config.color
  ) {
    try {
      await deps.setAgentColor(agentId, plan.config.color)
      completed.appliedColor = plan.config.color
      emitCheckpoint()
    } catch {
      // Best-effort: color write never blocks creating or finishing the agent.
    }
  }

  // Step: wait for the host to list the newly created/enabled agent.
  if (!completed.listed) {
    try {
      await deps.waitForListed(agentId)
      completed.listed = true
      emitCheckpoint()
    } catch (error) {
      return failAfterCreate('listed', error)
    }
  }

  // Step: bind selected model providers & toggle official source.
  if (plan.config.supportsProviders) {
    const desiredProviderIds = dedupeProviderIds(plan.config.selectedProviderIds)
    const needsBind =
      completed.appliedProviderIds === null
        ? desiredProviderIds.length > 0 || plan.config.providersDecided === true
        : !sameStringList(completed.appliedProviderIds, desiredProviderIds)
    if (needsBind) {
      try {
        await deps.bindProviders(agentId, desiredProviderIds)
        completed.appliedProviderIds = desiredProviderIds
        emitCheckpoint()
      } catch (error) {
        return failAfterCreate('providers', error)
      }
    }

    const desiredOfficialDisabled = !plan.config.officialEnabled
    const needsOfficialToggle =
      completed.appliedOfficialDisabled === null
        ? desiredOfficialDisabled
        : completed.appliedOfficialDisabled !== desiredOfficialDisabled
    if (needsOfficialToggle) {
      try {
        await deps.setOfficialDisabled(agentId, desiredOfficialDisabled)
        completed.appliedOfficialDisabled = desiredOfficialDisabled
        emitCheckpoint()
      } catch (error) {
        return failAfterCreate('official_disabled', error)
      }
    }
  }

  // Step: Codebuddy site for key-only added agents.
  if (
    plan.config.codebuddySite !== null &&
    completed.appliedCodebuddySite !== plan.config.codebuddySite
  ) {
    try {
      await deps.setCodebuddySite(agentId, plan.config.codebuddySite)
      completed.appliedCodebuddySite = plan.config.codebuddySite
      emitCheckpoint()
    } catch (error) {
      return failAfterCreate('codebuddy_site', error)
    }
  }

  // Step: API key write for added agents configured with API key sign-in.
  const trimmedKey = plan.config.apiKey?.trim() ?? ''
  if (!identity.useDefault && trimmedKey.length > 0 && !completed.apiKeyApplied) {
    try {
      await deps.setApiKey(agentId, trimmedKey)
      completed.apiKeyApplied = true
      emitCheckpoint()
    } catch (error) {
      return failAfterCreate('api_key', error)
    }
  }

  return {
    kind: 'completed',
    agentId,
    state: resetAddAgentFlowState(),
  }
}

/**
 * Rolls back a partially configured agent by removing it (and trashing its folder only when Kettu
 * created a brand-new managed directory for it). Keeps the checkpoint intact if removal fails so
 * the caller never loses track of the created agent.
 */
export async function rollbackAddAgentCheckpoint(
  state: AddAgentFlowState,
  deps: AddAgentRollbackDeps,
): Promise<AddAgentRollbackOutcome> {
  const checkpoint = state.checkpoint
  if (!checkpoint) {
    return { kind: 'noop', state }
  }
  try {
    await deps.removeAgent(checkpoint.agentId, checkpoint.createdFolder)
    return {
      kind: 'rolled_back',
      agentId: checkpoint.agentId,
      trashedFolder: checkpoint.createdFolder,
      state: resetAddAgentFlowState(),
    }
  } catch (error) {
    return {
      kind: 'rollback_failed',
      agentId: checkpoint.agentId,
      error,
      state,
    }
  }
}

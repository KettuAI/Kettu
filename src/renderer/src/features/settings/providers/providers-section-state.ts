// Pure host-scoped state transitions and async race guards for Settings > Model providers.

import type { DiscoveredConfigProvider, ModelProvider } from '@shared/providers'
import type { AddProviderStart } from './add-provider-dialog'

export interface ProvidersHostTarget {
  hostId: string | null
  hostEpoch: number
}

export interface LiveProvidersHostTarget extends ProvidersHostTarget {
  mounted: boolean
  active: boolean
}

export interface ProvidersAddDialogState {
  open: boolean
  start: AddProviderStart
}

export interface ProvidersRetryState {
  providerId: string
  seq: number
}

export interface ProvidersSectionState {
  hostId: string | null
  hostEpoch: number
  discovered: DiscoveredConfigProvider[]
  importing: DiscoveredConfigProvider | null
  retrying: ProvidersRetryState | null
  keyTarget: ModelProvider | null
  addState: ProvidersAddDialogState
  /** The provider added last, whose row lights up for a moment. */
  justAddedId: string | null
}

export const CLOSED_ADD_PROVIDER_STATE: ProvidersAddDialogState = {
  open: false,
  start: { kind: 'pick' },
}

export const STALE_PROVIDER_TARGET_ERROR =
  'The selected host changed before this provider action was submitted.'

export function createStaleProviderTargetError(): Error {
  return new Error(STALE_PROVIDER_TARGET_ERROR)
}

export function createProvidersSectionState(hostId: string | null): ProvidersSectionState {
  return {
    hostId,
    hostEpoch: 0,
    discovered: [],
    importing: null,
    retrying: null,
    keyTarget: null,
    addState: CLOSED_ADD_PROVIDER_STATE,
    justAddedId: null,
  }
}

export function providersHostTargetOf(
  state: Pick<ProvidersSectionState, 'hostId' | 'hostEpoch'>,
): ProvidersHostTarget {
  return { hostId: state.hostId, hostEpoch: state.hostEpoch }
}

export function isProvidersHostTargetMatch(
  state: Pick<ProvidersSectionState, 'hostId' | 'hostEpoch'>,
  target: ProvidersHostTarget,
): boolean {
  return state.hostId === target.hostId && state.hostEpoch === target.hostEpoch
}

export function isProvidersHostTargetCurrent(
  live: LiveProvidersHostTarget,
  target: ProvidersHostTarget,
): boolean {
  return live.mounted && live.hostId === target.hostId && live.hostEpoch === target.hostEpoch
}

/**
 * Reconciles host-scoped transient UI state when the selected host changes (manual switch or
 * remote host disconnect/removal fallback) or when the section becomes inactive.
 *
 * Switching hosts immediately clears discovered local configs, open dialogs, and retry indicators
 * while bumping `hostEpoch` so in-flight replies and stale dialog callbacks from the previous host
 * cannot apply even if the user later returns to the same `hostId`.
 */
export function syncProvidersSectionState(
  state: ProvidersSectionState,
  nextHostId: string | null,
  active: boolean,
): ProvidersSectionState {
  if (state.hostId !== nextHostId) {
    return {
      hostId: nextHostId,
      hostEpoch: state.hostEpoch + 1,
      discovered: [],
      importing: null,
      retrying: null,
      keyTarget: null,
      addState: CLOSED_ADD_PROVIDER_STATE,
      justAddedId: null,
    }
  }
  if (!active && (state.addState.open || state.keyTarget !== null || state.importing !== null)) {
    return {
      ...state,
      hostEpoch: state.hostEpoch + 1,
      importing: null,
      keyTarget: null,
      addState: CLOSED_ADD_PROVIDER_STATE,
      justAddedId: null,
    }
  }
  return state
}

export function applyProvidersDiscoverResult(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  seq: number,
  latestSeq: number,
  entries: DiscoveredConfigProvider[],
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target) || seq !== latestSeq) return state
  return { ...state, discovered: entries }
}

export function applyProvidersDiscoverError(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  seq: number,
  latestSeq: number,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target) || seq !== latestSeq) return state
  return { ...state, discovered: [] }
}

export function openAddProviderDialog(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  start: AddProviderStart,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  return { ...state, addState: { open: true, start } }
}

export function setAddProviderDialogOpen(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  open: boolean,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  if (state.addState.open === open) return state
  return { ...state, addState: { ...state.addState, open } }
}

export function setKeyDialogTarget(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  provider: ModelProvider | null,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  if (state.keyTarget === provider) return state
  return { ...state, keyTarget: provider }
}

export function setJustAddedProvider(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  providerId: string,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  return { ...state, justAddedId: providerId }
}

export function setImportDialogTarget(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  entry: DiscoveredConfigProvider | null,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  if (state.importing === entry) return state
  return { ...state, importing: entry }
}

export function startProviderRetry(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  providerId: string,
  seq: number,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  return { ...state, retrying: { providerId, seq } }
}

export function finishProviderRetry(
  state: ProvidersSectionState,
  target: ProvidersHostTarget,
  providerId: string,
  seq: number,
): ProvidersSectionState {
  if (!isProvidersHostTargetMatch(state, target)) return state
  if (state.retrying?.providerId !== providerId || state.retrying.seq !== seq) return state
  return { ...state, retrying: null }
}

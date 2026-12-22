import { create } from 'zustand'
import type { HarnessId } from '@shared/thread'
import { openHostSettingsItem } from './host-sections'

/** An Add agent dialog another part of the app asked for, filled in for a separate account. */
export interface AddAgentRequest {
  hostId: string | null
  harnessId: HarnessId
}

/** Waits here until the host's Agents list, which the request opens, shows the dialog. */
export const useAddAgentRequest = create<{ request: AddAgentRequest | null }>(() => ({
  request: null,
}))

/**
 * Opens Settings at the host's agents with Add agent filled in for one more agent of the harness,
 * with a sign-in of its own and the computer's shared configuration.
 */
export function requestSeparateAgent(hostId: string | null, harnessId: HarnessId): void {
  useAddAgentRequest.setState({ request: { hostId, harnessId } })
  openHostSettingsItem(hostId, 'agents', null)
}

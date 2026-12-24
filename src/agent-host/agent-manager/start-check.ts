// Why an agent cannot start, told at once from what is known: `ensureReady` must not wait between
// its last check and the start.

import type { HarnessReason } from '@shared/agent-host'
import type { LaunchSpec } from '../catalog'
import { HostError } from '../errors'
import { t } from '../i18n'
import { installsOnStart } from '../install-offer'
import type { Slot } from './slot'

/** What a start of the agent launches, null for an install first; throws `agent_unavailable`. */
export function startSpec(slot: Slot, quitting: boolean): LaunchSpec | null {
  const { h, id: agentId } = slot
  const { detection } = h
  if (quitting) {
    throw new HostError('agent_unavailable', t('agent.hostStopping', { agent: slot.name }), {
      agentId,
      state: detection?.state ?? 'available',
    })
  }
  if (slot.state === 'failed') {
    throw new HostError(
      'agent_unavailable',
      slot.detail ?? t('agent.failedToStart', { agent: slot.name }),
      { agentId, state: 'failed' },
    )
  }
  if (detection?.state !== 'available') {
    throw new HostError(
      'agent_unavailable',
      detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
      {
        agentId,
        state: detection?.state ?? 'not-installed',
        reason: detection?.reason ?? { kind: 'not-installed' },
      },
    )
  }
  if (!detection.spec && !installsOnStart(h.def, detection.adapter)) {
    // Kettu's own copy is gone, and a start no longer installs it unasked.
    throw new HostError('agent_unavailable', t('agent.notInstalled', { agent: slot.name }), {
      agentId,
      state: 'not-installed',
      reason: { kind: 'not-installed' } satisfies HarnessReason,
    })
  }
  return detection.spec
}

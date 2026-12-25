// The agent an external account's Bot runs on: none the user picks or installs, so no list shows
// it, nothing is looked for on the computer, and its processes get none of the user's credentials.

import type { AgentDefinition } from '../catalog'
import type { Env } from '../find-command'
import { programEnv } from '../plugin-runtime/program-env'
import { Harness, Slot } from './slot'
import type { AgentId } from '@shared/thread'

export function externalSlot(agentId: AgentId, def: AgentDefinition): Slot {
  const h = new Harness(def, agentId)
  const slot = new Slot(agentId, h, null)
  detectExternal(h, [slot])
  return slot
}

/** Always there: whether the account answers is its connection's to say. */
export function detectExternal(h: Harness, slots: readonly Slot[]): void {
  h.detection = {
    state: 'available',
    adapter: null,
    spec: {
      command: '',
      args: [],
      env: {},
      shell: false,
      display: { command: h.def.name, args: [], env: {} },
    },
  }
  for (const slot of slots) {
    if (slot.launched || slot.starting || slot.state === 'failed') continue
    slot.state = 'available'
    slot.detail = null
  }
}

/** The environment without the user's keys; a proxy stays, without its sign-in. */
export const externalEnv = (env: Env): Env => programEnv(env)

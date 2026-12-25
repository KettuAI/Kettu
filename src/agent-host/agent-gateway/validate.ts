// Checks a client's change to which of a gateway's models an agent's menu lists.

import type { AgentGatewayUpdate } from '@shared/agent-gateway'
import { PROVIDER_MAX_MODELS, PROVIDER_NEW_MODELS } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import { isObject } from '../settings-file'

const MODEL_ID_CHARS = 500

function modelIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > PROVIDER_MAX_MODELS) {
    throw invalidParams(`ticks.ids must be an array of at most ${PROVIDER_MAX_MODELS} models`)
  }
  return value.map((id: unknown) => {
    if (typeof id !== 'string' || id === '' || id.length > MODEL_ID_CHARS) {
      throw invalidParams('ticks.ids must hold model ids')
    }
    return id
  })
}

export function validateGatewayUpdate(
  params: Record<string, unknown>,
  agentId: (params: Record<string, unknown>) => AgentId,
): AgentGatewayUpdate {
  const update: AgentGatewayUpdate = { agentId: agentId(params) }
  const { ticks, newModels } = params
  if (ticks !== undefined) {
    if (!isObject(ticks) || typeof ticks.enabled !== 'boolean') {
      throw invalidParams('ticks must say which models and whether they are in the menu')
    }
    update.ticks = { ids: modelIds(ticks.ids), enabled: ticks.enabled }
  }
  if (newModels !== undefined) {
    const policy = PROVIDER_NEW_MODELS.find((one) => one === newModels)
    if (!policy) throw invalidParams('newModels is not a choice for new models')
    update.newModels = policy
  }
  return update
}

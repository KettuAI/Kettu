// 智能体模型服务商绑定与会话服务商切换 RPC 的严格入参校验。

import type {
  AgentDefaultProviderChoice,
  AgentProviderBindingUpdateInput,
  AgentProviderSelectionInput,
} from '@shared/agent-providers'
import {
  isProviderProtocol,
  PROVIDER_MAX_COUNT,
  PROVIDER_MAX_MODEL_ID_CHARS,
  PROVIDER_MAX_NAME_CHARS,
} from '@shared/providers'
import { isAgentId, type AgentId, type SessionProviderView } from '@shared/thread'
import { invalidParams } from '../errors'
import { validateProviderId } from './validate'

type Fields = Record<string, unknown>

const DISCOVERED_ID_MAX_CHARS = 256
const MAX_CONTEXT_TOKENS = 100_000_000

function fields(value: unknown, label = 'params'): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidParams(`${label} must be an object`)
  }
  return value as Fields
}

function validateAgentId(value: unknown, key = 'agentId'): AgentId {
  if (typeof value !== 'string' || !isAgentId(value)) {
    throw invalidParams(`${key} must be a valid agent id`)
  }
  return value
}

function validateModelId(value: unknown, key: string): string {
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  const trimmed = value.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > PROVIDER_MAX_MODEL_ID_CHARS ||
    /\s|\0/.test(trimmed)
  ) {
    throw invalidParams(`${key} must be a valid model id`)
  }
  return trimmed
}

function validateOptionalModelId(value: unknown, key: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  return validateModelId(value, key)
}

function validateOptionalContextWindow(value: unknown, key: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_CONTEXT_TOKENS
  ) {
    throw invalidParams(`${key} must be a positive integer or null`)
  }
  return value
}

export function validateOptionalSessionProvider(
  value: unknown,
): SessionProviderView | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const o = fields(value, 'provider')
  const providerId = validateProviderId(o.providerId, 'provider.providerId')
  const model = validateModelId(o.model, 'provider.model')
  if (o.protocol !== undefined) {
    if (!isProviderProtocol(o.protocol)) {
      throw invalidParams('provider.protocol must be anthropic, chat, or responses')
    }
    return { providerId, model, protocol: o.protocol }
  }
  return { providerId, model }
}

export function validateAgentProviderAgentParam(params: unknown): { agentId: AgentId } {
  const o = fields(params)
  return { agentId: validateAgentId(o.agentId) }
}

export function validateAgentProvidersSetSelected(params: unknown): {
  agentId: AgentId
  selections: AgentProviderSelectionInput[]
} {
  const o = fields(params)
  const agentId = validateAgentId(o.agentId)
  if (!Array.isArray(o.selections) || o.selections.length > PROVIDER_MAX_COUNT) {
    throw invalidParams(`selections must be an array of at most ${PROVIDER_MAX_COUNT} items`)
  }
  const seen = new Set<string>()
  const selections: AgentProviderSelectionInput[] = []
  for (const item of o.selections) {
    const entry = fields(item, 'selections[]')
    const providerId = validateProviderId(entry.providerId, 'selections[].providerId')
    if (seen.has(providerId)) {
      throw invalidParams(`Duplicate providerId "${providerId}"`)
    }
    seen.add(providerId)
    const out: AgentProviderSelectionInput = { providerId }
    if (entry.mainModel !== undefined && entry.mainModel !== '') {
      out.mainModel = validateModelId(entry.mainModel, 'selections[].mainModel')
    }
    const fastModel = validateOptionalModelId(entry.fastModel, 'selections[].fastModel')
    if (fastModel !== undefined) out.fastModel = fastModel
    const subagentModel = validateOptionalModelId(entry.subagentModel, 'selections[].subagentModel')
    if (subagentModel !== undefined) out.subagentModel = subagentModel
    const contextWindow = validateOptionalContextWindow(
      entry.contextWindow,
      'selections[].contextWindow',
    )
    if (contextWindow !== undefined) out.contextWindow = contextWindow
    if (entry.convert !== undefined) {
      if (typeof entry.convert !== 'boolean') {
        throw invalidParams('selections[].convert must be a boolean')
      }
      out.convert = entry.convert
    }
    selections.push(out)
  }
  return { agentId, selections }
}

export function validateAgentProviderUpdateBinding(params: unknown): {
  agentId: AgentId
  binding: AgentProviderBindingUpdateInput
} {
  const o = fields(params)
  const agentId = validateAgentId(o.agentId)
  const b = fields(o.binding, 'binding')
  const binding: AgentProviderBindingUpdateInput = {
    providerId: validateProviderId(b.providerId, 'binding.providerId'),
  }
  if (b.mainModel !== undefined && b.mainModel !== null && b.mainModel !== '') {
    binding.mainModel = validateModelId(b.mainModel, 'binding.mainModel')
  }
  const fastModel = validateOptionalModelId(b.fastModel, 'binding.fastModel')
  if (fastModel !== undefined) binding.fastModel = fastModel
  const subagentModel = validateOptionalModelId(b.subagentModel, 'binding.subagentModel')
  if (subagentModel !== undefined) binding.subagentModel = subagentModel
  const contextWindow = validateOptionalContextWindow(b.contextWindow, 'binding.contextWindow')
  if (contextWindow !== undefined) binding.contextWindow = contextWindow
  if (b.terminal !== undefined) {
    const t = fields(b.terminal, 'binding.terminal')
    if (typeof t.enabled !== 'boolean') {
      throw invalidParams('binding.terminal.enabled must be a boolean')
    }
    binding.terminal = { enabled: t.enabled }
  }
  if (b.convert !== undefined) {
    if (typeof b.convert !== 'boolean') {
      throw invalidParams('binding.convert must be a boolean')
    }
    binding.convert = b.convert
  }
  return { agentId, binding }
}

export function validateAgentProviderDisconnect(params: unknown): {
  agentId: AgentId
  providerId: string
} {
  const o = fields(params)
  return {
    agentId: validateAgentId(o.agentId),
    providerId: validateProviderId(o.providerId),
  }
}

export function validateAgentProviderSetDefault(params: unknown): {
  agentId: AgentId
  choice: AgentDefaultProviderChoice | null
} {
  const o = fields(params)
  const agentId = validateAgentId(o.agentId)
  if (o.choice === null || o.choice === undefined) {
    return { agentId, choice: null }
  }
  const c = fields(o.choice, 'choice')
  if (c.kind === 'official') {
    const model = validateOptionalModelId(c.model, 'choice.model')
    return { agentId, choice: { kind: 'official', ...(model !== undefined ? { model } : {}) } }
  }
  if (c.kind === 'provider') {
    const providerId = validateProviderId(c.providerId, 'choice.providerId')
    const model = validateOptionalModelId(c.model, 'choice.model')
    return {
      agentId,
      choice: { kind: 'provider', providerId, ...(model !== undefined ? { model } : {}) },
    }
  }
  throw invalidParams('choice.kind must be official or provider')
}

export function validateAgentProviderSetOfficialDisabled(params: unknown): {
  agentId: AgentId
  disabled: boolean
} {
  const o = fields(params)
  const agentId = validateAgentId(o.agentId)
  if (typeof o.disabled !== 'boolean') {
    throw invalidParams('disabled must be a boolean')
  }
  return { agentId, disabled: o.disabled }
}

export function validateProvidersDiscover(params: unknown): { agentId?: AgentId } | undefined {
  if (params === undefined || params === null) return undefined
  const o = fields(params)
  if (o.agentId === undefined) return {}
  return { agentId: validateAgentId(o.agentId) }
}

export function validateAgentProviderImport(params: unknown): {
  agentId: AgentId
  discoveredId: string
  name: string
  bindAgent?: boolean
} {
  const o = fields(params)
  const agentId = validateAgentId(o.agentId)
  if (
    typeof o.discoveredId !== 'string' ||
    o.discoveredId.trim().length === 0 ||
    o.discoveredId.length > DISCOVERED_ID_MAX_CHARS
  ) {
    throw invalidParams('discoveredId must be a non-empty string')
  }
  if (
    typeof o.name !== 'string' ||
    o.name.trim().length === 0 ||
    o.name.trim().length > PROVIDER_MAX_NAME_CHARS
  ) {
    throw invalidParams('name must be a non-empty string')
  }
  if (o.bindAgent !== undefined && typeof o.bindAgent !== 'boolean') {
    throw invalidParams('bindAgent must be a boolean')
  }
  return {
    agentId,
    discoveredId: o.discoveredId.trim(),
    name: o.name.trim(),
    ...(o.bindAgent !== undefined ? { bindAgent: o.bindAgent } : {}),
  }
}

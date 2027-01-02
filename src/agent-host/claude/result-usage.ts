import { normalizeModel } from '../usage/model'
import { isOfficialAnthropicEndpoint } from './entrypoint'
import { SYNTHETIC_MODEL } from './mapper'

export function ignoreSdkCostOnOpen(url: string | null, previous = false): boolean {
  return previous || (url !== null && url.trim() !== '' && !isOfficialAnthropicEndpoint(url))
}

export function isNonClaudeModel(name: string | null): boolean {
  const model = name?.trim()
  if (!model || model === SYNTHETIC_MODEL) return false
  return !/^(?:(?:[\w-]+\.)?anthropic\.)?claude-/.test(normalizeModel(model))
}

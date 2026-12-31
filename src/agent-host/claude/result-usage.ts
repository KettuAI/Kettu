import { normalizeModel } from '../usage/model'
import { isOfficialAnthropicEndpoint } from './entrypoint'
import { SYNTHETIC_MODEL } from './mapper'

export function ignoreSdkCostOnOpen(url: string | null, previous = false): boolean {
  return previous || (url !== null && url.trim() !== '' && !isOfficialAnthropicEndpoint(url))
}

/** Bedrock model ids and inference profile ARNs can prefix Claude with e.g. us.anthropic. */
export function isNonClaudeModel(model: string | null): boolean {
  if (!model || model === SYNTHETIC_MODEL) return false
  return !/^(?:(?:[\w-]+\.)?anthropic\.)?claude-/.test(normalizeModel(model))
}

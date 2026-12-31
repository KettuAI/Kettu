import { normalizeModel } from '../usage/model'
import { isOfficialAnthropicEndpoint } from './entrypoint'

export function ignoreSdkCostOnOpen(url: string | null, previous = false): boolean {
  return previous || (url !== null && !isOfficialAnthropicEndpoint(url))
}

/** Bedrock model ids and inference profile ARNs can prefix Claude with e.g. us.anthropic. */
export function isNonClaudeModel(model: string): boolean {
  return !/^(?:(?:[\w-]+\.)?anthropic\.)?claude-/.test(normalizeModel(model))
}

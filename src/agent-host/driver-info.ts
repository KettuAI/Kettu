// Status and stored threads need these capabilities before any connection code is loaded.
import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'
import { restoreOmpConfig } from './acp/omp-access'
import { restoreConfig as restoreClaudeConfig } from './claude/stored-config'
import type { AgentDriver } from './driver'

export type DriverInfo = Pick<AgentDriver, 'reads' | 'restoreConfig'>

function restoreConfig(
  config: readonly ConfigOption[],
  legacy?: unknown,
  agentId?: AgentId,
): ConfigOption[] {
  if (agentId && harnessOf(agentId) === 'omp') {
    return restoreOmpConfig(config, legacy)
  }
  return [...config]
}

export const ACP_INFO: DriverInfo = { restoreConfig }
export const CLAUDE_INFO: DriverInfo = {
  reads: { limits: true, context: true },
  restoreConfig: restoreClaudeConfig,
}
export const CODEX_INFO: DriverInfo = { reads: { limits: true, contextEstimates: true } }
